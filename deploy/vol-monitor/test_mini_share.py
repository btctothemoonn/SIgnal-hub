import asyncio
import tempfile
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
        async with publisher(URL, path) as send:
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
