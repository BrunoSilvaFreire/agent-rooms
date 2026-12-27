#!/usr/bin/python3 -I
"""Plain HTTP on 127.0.0.1 to the agents gateway over TLS.

Agent programs each have their own way to trust a private certificate, or none. This is the one
place that checks it, so no program has to trust another certificate authority. It adds no
credentials: whoever connects must still send this host's key.

"""
import asyncio
import os
import ssl
import sys

HOST, _, REMOTE_PORT = os.environ["AGENTS_GATEWAY"].partition(":")  # For example gateway.example.com:8443.
PORT = int(os.environ.get("AGENTS_TUNNEL_PORT", "18790"))
PATIENCE = 20  # Seconds.
CA = os.path.expanduser("~/.config/agents-gateway/ca.crt")


async def copy(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except (OSError, ssl.SSLError):
        pass
    finally:
        writer.close()


async def connect() -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
    """Waits out a restart of the gateway, about five seconds. Nothing was sent yet, so trying again is safe."""
    deadline = asyncio.get_running_loop().time() + PATIENCE
    while True:
        try:
            # A lost packet costs seconds on this link. Hooks have their own limit of two seconds.
            return await asyncio.wait_for(asyncio.open_connection(HOST, int(REMOTE_PORT or 443), ssl=TLS), 15)
        except (OSError, asyncio.TimeoutError) as error:
            if isinstance(error, ssl.SSLError) or asyncio.get_running_loop().time() > deadline:
                raise
            await asyncio.sleep(1)


async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        up_reader, up_writer = await connect()
    except (OSError, asyncio.TimeoutError) as error:
        print(f"gateway unreachable: {error!r}", file=sys.stderr, flush=True)
        writer.close()
        return
    await asyncio.gather(copy(reader, up_writer), copy(up_reader, writer))


async def main() -> None:
    server = await asyncio.start_server(handle, "127.0.0.1", PORT)
    async with server:
        await server.serve_forever()


TLS = ssl.create_default_context(cafile=CA if os.path.exists(CA) else None)
asyncio.run(main())
