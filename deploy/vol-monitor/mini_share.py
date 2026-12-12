"""One local copy of Binance's raw miniTicker array, before either detector."""
import asyncio
import os
import socket
import stat
import struct
from contextlib import asynccontextmanager
from pathlib import Path

import websockets

SOCKET = Path.home() / ".cache" / "vol-monitor-feed" / "mini.sock"
URL = 'wss://fstream.binance.com/market/ws/!miniTicker@arr'
LIMIT = 2**21


@asynccontextmanager
async def publisher(url, path=SOCKET):
    readers = set()

    async def accept(reader, writer):
        try:
            if len(readers) < 2:
                readers.add(writer)
                await reader.read(1)
        except OSError:
            pass
        finally:
            readers.discard(writer)
            writer.close()

    def broadcast(frame):
        for writer in tuple(readers):
            try:
                if writer.transport.get_write_buffer_size() > LIMIT:
                    writer.transport.abort()
                    readers.discard(writer)
                else:
                    data = frame.encode() if isinstance(frame, str) else frame
                    writer.write(len(data).to_bytes(4, 'big') + data)
            except (OSError, RuntimeError):
                readers.discard(writer)
                writer.close()

    server = None
    try:
        if url == URL:
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            info = path.parent.lstat()
            if (stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid()
                    and not info.st_mode & 0o077):
                server = await asyncio.start_unix_server(accept, path=str(path), start_serving=False)
                path.chmod(0o600)
                await server.start_serving()
    except OSError:
        if server:
            server.close()
            server = None
    try:
        yield broadcast
    finally:
        if server:
            server.close()
        for writer in tuple(readers):
            writer.transport.abort()


class Reader:
    def __init__(self, stream):
        self.stream = stream

    async def recv(self):
        length = int.from_bytes(await self.stream.readexactly(4), 'big')
        if not 0 < length <= LIMIT:
            raise ValueError('bad miniTicker frame')
        return await self.stream.readexactly(length)


def trusted_path(path):
    folder = path.parent.lstat()
    endpoint = path.lstat()
    return (stat.S_ISDIR(folder.st_mode) and stat.S_ISSOCK(endpoint.st_mode)
            and folder.st_uid == endpoint.st_uid == os.getuid()
            and stat.S_IMODE(folder.st_mode) == 0o700
            and stat.S_IMODE(endpoint.st_mode) == 0o600)


def peer_uid(writer):
    sock = writer.get_extra_info("socket")
    if sock is None or not hasattr(socket, "SO_PEERCRED"):
        return None
    cred = struct.Struct("iII")
    return cred.unpack(sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, cred.size))[1]


@asynccontextmanager
async def subscribe(url, path=SOCKET, direct=False):
    if not direct and url == URL:
        writer = None
        try:
            if not trusted_path(path):
                raise PermissionError("unsafe relay path")
            stream, writer = await asyncio.wait_for(asyncio.open_unix_connection(str(path)), 1)
            if peer_uid(writer) != os.getuid() or not trusted_path(path):
                raise PermissionError("untrusted relay")
        except (OSError, TimeoutError, struct.error):
            if writer is not None:
                writer.close()
        else:
            try:
                yield Reader(stream)
            except asyncio.IncompleteReadError as exc:
                raise ConnectionError("miniTicker relay closed") from exc
            finally:
                writer.close()
            return
    async with websockets.connect(url, open_timeout=12, close_timeout=3, max_queue=2,
                                  max_size=LIMIT, ping_interval=None) as ws:
        yield ws
