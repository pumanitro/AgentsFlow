"""The voice service's half of a WebRTC call, for the phone end-to-end run.

  uv run --with aiortc --with aiohttp --with numpy python answerer.py --port 47891 [--advertise 10.0.2.2]
  uv run --with aiortc --with aiohttp --with numpy python answerer.py --self-test

The stand-in GPT-Live server passes the phone's offer here (POST /answer) and hands the answer back. This side sends
audio (silence, or a tone after POST /tone), counts what arrives from the phone and sends one message on the data
channel. GET /calls lists every call: numbers and states only.

Media is bound to 127.0.0.1 only. An emulator reaches that address as 10.0.2.2, so that is what the answer advertises.
"""
import argparse
import asyncio
import fractions
import json
import time
from collections import deque

import aioice.ice
import numpy as np
from aiohttp import ClientSession, web
from aiortc import MediaStreamTrack, RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from av import AudioFrame

aioice.ice.get_host_addresses = lambda use_ipv4, use_ipv6: ["127.0.0.1"]

RATE, SAMPLES = 48_000, 960  # 20 ms
TONE_HZ, TONE_PEAK = 440, 6_000  # about -18 dBFS: above the app's "LISA is speaking" threshold
calls = []
tone = {"on": False}


class Voice(MediaStreamTrack):
    kind = "audio"

    def __init__(self):
        super().__init__()
        self.start, self.n = None, 0

    async def recv(self):
        if self.start is None:
            self.start = time.monotonic()
        await asyncio.sleep(max(0, self.start + self.n * SAMPLES / RATE - time.monotonic()))
        t = np.arange(self.n * SAMPLES, (self.n + 1) * SAMPLES)
        pcm = (np.sin(2 * np.pi * TONE_HZ * t / RATE) * (TONE_PEAK if tone["on"] else 0)).astype(np.int16)
        frame = AudioFrame.from_ndarray(pcm.reshape(1, -1), format="s16", layout="mono")
        frame.sample_rate, frame.pts, frame.time_base = RATE, self.n * SAMPLES, fractions.Fraction(1, RATE)
        self.n += 1
        return frame


class Call:
    def __init__(self):
        self.pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.last = deque(maxlen=50)  # loudest sample of each of the newest 50 frames, one second
        self.info = {"at": time.time(), "connection": "new", "channel": None, "channelOpen": False, "messagesIn": 0,
                     "frames": 0, "peak": 0, "lastFrameAt": None, "connectedAt": None, "closedAt": None}
        pc, info = self.pc, self.info

        @pc.on("connectionstatechange")
        async def _():
            info["connection"] = pc.connectionState
            if pc.connectionState == "connected":
                info["connectedAt"] = time.time()
            if pc.connectionState in ("closed", "failed") and not info["closedAt"]:
                info["closedAt"] = time.time()
                await pc.close()

        @pc.on("datachannel")
        def _(channel):
            info["channel"], info["channelOpen"] = channel.label, True
            channel.send(json.dumps({"type": "session.started"}))
            channel.on("message", lambda _m: info.__setitem__("messagesIn", info["messagesIn"] + 1))
            channel.on("close", lambda: info.__setitem__("channelOpen", False))

        @pc.on("track")
        def _(track):
            asyncio.ensure_future(self.listen(track))

    async def listen(self, track):
        try:
            while True:
                frame = await track.recv()
                self.info["frames"] += 1
                self.info["lastFrameAt"] = time.time()
                self.last.append(int(np.abs(frame.to_ndarray().astype(np.int32)).max()))
                self.info["peak"] = max(self.info["peak"], self.last[-1])
        except Exception:  # the track ended
            pass

    async def answer(self, sdp, advertise):
        await self.pc.setRemoteDescription(RTCSessionDescription(sdp=sdp, type="offer"))
        self.pc.addTrack(Voice())
        await self.pc.setLocalDescription(await self.pc.createAnswer())
        return self.pc.localDescription.sdp.replace("127.0.0.1", advertise)

    async def report(self):
        packets = lost = 0
        if self.pc.connectionState != "closed":
            for s in (await self.pc.getStats()).values():
                if s.type == "inbound-rtp":
                    packets, lost = s.packetsReceived, s.packetsLost
            self.info["packets"], self.info["packetsLost"] = max(packets, self.info.get("packets", 0)), lost
        recent = self.info["lastFrameAt"] and time.time() - self.info["lastFrameAt"] < 1.5  # a muted phone stops sending
        return {"packets": 0, **self.info, "peakNow": max(self.last, default=0) if recent else 0}


def app(advertise):
    async def answer(req):
        call = Call()
        calls.append(call)
        try:
            return web.json_response({"type": "answer", "sdp": await call.answer((await req.json())["sdp"], advertise)})
        except Exception as e:
            print(f"answer failed: {type(e).__name__}", flush=True)
            return web.json_response({"error": type(e).__name__}, status=500)

    async def set_tone(req):
        tone["on"] = bool((await req.json()).get("on"))
        return web.json_response(tone)

    async def list_calls(_req):
        return web.json_response([await c.report() for c in calls])

    a = web.Application()
    a.add_routes([web.post("/answer", answer), web.post("/tone", set_tone), web.get("/calls", list_calls)])
    return a


async def serve(port, advertise):
    runner = web.AppRunner(app(advertise), access_log=None)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", port).start()
    return runner


async def self_test(port):
    """A second WebRTC peer plays the phone, over the same HTTP route the stand-in uses."""
    runner = await serve(port, "127.0.0.1")
    phone = RTCPeerConnection(RTCConfiguration(iceServers=[]))
    channel = phone.createDataChannel("oai-events")
    greeting = asyncio.get_running_loop().create_future()
    channel.on("message", lambda m: greeting.done() or greeting.set_result(m))
    phone.addTrack(Voice())
    await phone.setLocalDescription(await phone.createOffer())
    base = f"http://127.0.0.1:{port}"
    async with ClientSession() as http:
        async with http.post(f"{base}/answer", json={"type": "offer", "sdp": phone.localDescription.sdp}) as r:
            await phone.setRemoteDescription(RTCSessionDescription(sdp=(await r.json())["sdp"], type="answer"))
        await asyncio.wait_for(greeting, 20)
        await http.post(f"{base}/tone", json={"on": True})
        await asyncio.sleep(3)
        during = (await (await http.get(f"{base}/calls")).json())[-1]
        await phone.close()
        await asyncio.sleep(2)
        after = (await (await http.get(f"{base}/calls")).json())[-1]
    await runner.cleanup()
    print(json.dumps({"during": during, "after": after}, indent=1))
    ok = during["connection"] == "connected" and during["channel"] == "oai-events" and during["packets"] > 50 \
        and during["frames"] > 50 and during["peak"] > 1000 and after["connection"] == "closed"
    print("SELF-TEST", "PASS" if ok else "FAIL")
    return 0 if ok else 1


async def main():
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=47891)
    p.add_argument("--advertise", default="10.0.2.2")
    p.add_argument("--self-test", action="store_true")
    o = p.parse_args()
    if o.self_test:
        return await self_test(o.port)
    await serve(o.port, o.advertise)
    print(f"answerer listening on http://127.0.0.1:{o.port}", flush=True)
    await asyncio.Event().wait()


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
