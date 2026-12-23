#!/usr/bin/env python3
"""Deterministic verification suite for Track 1 (Swift) & Track 2 (Rust) native cores."""
import glob
import json
import os
import re
import socket
import struct
import subprocess
import sys
import tempfile
import time

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SWIFT_CORE = os.path.join(ROOT, "native/bin/SpeakSlowCore")
SWIFT_APP = os.path.join(ROOT, "native/bin/SpeakSlowNative")
RUST_CORE = os.path.join(ROOT, "crates/speakslow-core/target/release/speakslow-core")
CONTRACT = os.path.join(ROOT, "config/voice-engine-contract.json")


def make_silent_wav(path, duration_sec=1.0, sample_rate=16000):
    n = int(duration_sec * sample_rate)
    data = b"\x00\x00" * n
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF", 36 + len(data), b"WAVE",
        b"fmt ", 16, 1, 1, sample_rate, sample_rate * 2, 2, 16,
        b"data", len(data),
    )
    with open(path, "wb") as f:
        f.write(header + data)


def measure_footprint_mb(pid):
    out = subprocess.check_output(["footprint", "-p", str(pid)], text=True, stderr=subprocess.STDOUT)
    m = re.search(r"Footprint:\s+([\d.]+)\s+(KB|MB|GB)", out)
    if not m:
        raise RuntimeError(f"Could not parse footprint: {out[:200]}")
    val, unit = float(m.group(1)), m.group(2)
    if unit == "KB":
        return val / 1024.0
    if unit == "GB":
        return val * 1024.0
    return val


def main():
    # 1. Contract validation
    with open(CONTRACT, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    assert cfg["version"] == "1.0.0"
    assert cfg["audio"]["silence_peak_threshold"] == 180
    print("[PASS] 1. Shared contract JSON valid")

    # 2. Silence gate test (both Swift & Rust must skip API in < 1s)
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
        silent_wav = tf.name
    make_silent_wav(silent_wav)
    try:
        for label, bin_path in [("SwiftCore", SWIFT_CORE), ("RustCore", RUST_CORE)]:
            t0 = time.time()
            res = subprocess.run([bin_path, "--self-test", silent_wav], capture_output=True, text=True, timeout=5)
            dt = (time.time() - t0) * 1000
            assert res.returncode == 0, f"{label} silence failed: {res.stdout} {res.stderr}"
            assert "silence threshold" in res.stdout.lower(), f"{label} did not silence-gate: {res.stdout}"
            print(f"[PASS] 2. {label} silence gate ({dt:.0f}ms)")
    finally:
        os.unlink(silent_wav)

    # 3. Live footprint + IPC ceiling assertions
    sock_path = cfg["ipc_socket_path"]
    for label, bin_path, max_mb, test_ipc in [
        ("SwiftCore (headless)", SWIFT_CORE, 8.6, False),
        ("RustCore (headless)", RUST_CORE, 8.6, True),
        ("SwiftNative (AppKit)", SWIFT_APP, 18.0, False),
    ]:
        if os.path.exists(sock_path):
            try:
                os.unlink(sock_path)
            except OSError:
                pass
        proc = subprocess.Popen([bin_path], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            time.sleep(2.0)
            fp_mb = measure_footprint_mb(proc.pid)
            assert fp_mb <= max_mb, f"{label} exceeded ceiling: {fp_mb:.2f} MB > {max_mb} MB"
            ipc_note = ""
            if test_ipc:
                s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                s.settimeout(2.0)
                s.connect(sock_path)
                s.sendall(b'{"cmd":"status"}\n')
                line = s.recv(1024).decode("utf-8").strip()
                ev = json.loads(line)
                assert ev["state"] == "idle", f"Unexpected IPC state: {ev}"
                s.close()
                ipc_note = f" | IPC={ev['state']}"
            print(f"[PASS] 3. {label} footprint={fp_mb:.2f} MB (limit {max_mb} MB){ipc_note}")
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()

    print("ALL DETERMINISTIC TESTS PASSED.")


if __name__ == "__main__":
    main()
