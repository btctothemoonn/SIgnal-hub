import asyncio
import tempfile
import os
from pathlib import Path
from unittest.mock import patch
from contextlib import asynccontextmanager
from mini_share import publisher, subscribe, Reader, URL


@asynccontextmanager
async def native(*args, **kwargs):
    yield "native"


async def test(path):
    with patch("websockets.connect", native):
        async with subscribe(URL, path) as ws:
            assert ws == "native"
        path.write_bytes(b"regular")
        async with subscribe(URL, path) as ws:
            assert ws == "native"
        path.unlink()
        async with publisher(URL, path) as send:
            for target, mode in [(path, 0o600), (path.parent, 0o700)]:
                target.chmod(0o777)
                async with subscribe(URL, path) as ws:
                    assert ws == "native"
                target.chmod(mode)
            for uid in (None, os.getuid() + 1):
                with patch("mini_share.peer_uid", return_value=uid):
                    async with subscribe(URL, path) as ws:
                        assert ws == "native"
            with patch("mini_share.os.getuid", return_value=os.getuid() + 1):
                async with subscribe(URL, path) as ws:
                    assert ws == "native"
            await asyncio.sleep(0.01)
            async with subscribe(URL, path) as ws:
                assert isinstance(ws, Reader)
                await asyncio.sleep(0.01)
                frames = [b'[{"st":2}]', b'[{"st":1}]', b"x" * 75000]
                for frame in frames:
                    send(frame)
                for frame in frames:
                    assert await asyncio.wait_for(ws.recv(), 1) == frame
                async with subscribe(URL, path, direct=True) as direct:
                    assert direct == "native"
        try:
            async with subscribe(URL, path) as ws:
                assert ws == "native"
        except ConnectionError:
            raise AssertionError("failed to revert to native")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        asyncio.run(test(Path(directory) / 'test.sock'))
