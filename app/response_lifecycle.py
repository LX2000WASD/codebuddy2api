"""Own upstream work until the client disconnects or the response finishes."""
from __future__ import annotations

import asyncio

from starlette.responses import StreamingResponse

from .upstream_io import UpstreamResponseError


class ClientHungUp(Exception):
    """Signal client cancellation before a response is ready."""


async def _listen_for_hangup(request):
    """Wait for http.disconnect while ignoring remaining request-body messages."""
    while True:
        message = await request.receive()
        if message.get("type") == "http.disconnect":
            return


async def await_or_hangup(awaitable, request):
    """Await upstream work, cancelling and draining it on disconnect; await directly without a request."""
    if request is None:
        return await awaitable
    work = asyncio.ensure_future(awaitable)
    watch = asyncio.ensure_future(_listen_for_hangup(request))
    try:
        done, _ = await asyncio.wait((work, watch), return_when=asyncio.FIRST_COMPLETED)
        if work in done:
            return work.result()   # Preserve a result that completed first.
        raise ClientHungUp
    finally:
        work.cancel()
        watch.cancel()
        await asyncio.gather(work, watch, return_exceptions=True)


def _drain_teardown(future):
    if not future.cancelled():
        future.exception()


async def _teardown_finished(task):
    """Bound isolated cleanup even when an ASGI cancel scope keeps cancelling its caller."""
    for _ in range(100):
        if task.done():
            _drain_teardown(task)
            return
        try:
            await asyncio.wait([task], timeout=0.01)
        except asyncio.CancelledError:
            pass
    task.add_done_callback(_drain_teardown)


async def _next_segment(stream):
    task = asyncio.ensure_future(anext(stream))
    try:
        return await asyncio.shield(task)
    except BaseException:
        task.cancel()
        await _teardown_finished(task)
        raise


async def close_stream(stream):
    """Finish generator cleanup independently of cancellation of the sending task."""
    if stream is not None:
        await _teardown_finished(asyncio.ensure_future(stream.aclose()))


async def prefetch_stream(stream):
    """Do not transfer ownership to the response until there is a first segment."""
    try:
        return stream, await _next_segment(stream)
    except StopAsyncIteration:
        await close_stream(stream)
        raise UpstreamResponseError(502, b'{"error":{"message":"upstream returned an empty stream",'
                                         b'"type":"upstream_error","code":"empty_response"}}') from None
    except BaseException:
        await close_stream(stream)
        raise


class DeferredStreamResponse(StreamingResponse):
    """Defer routing until ASGI monitors disconnects, and HTTP 200 until prefetch succeeds."""

    def __init__(self, plan):
        self._plan = plan
        super().__init__(content=(), media_type="text/event-stream",
                         headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    async def stream_response(self, send):
        stream, chunk = await self._plan()
        try:
            await send({"type": "http.response.start", "status": self.status_code,
                        "headers": self.raw_headers})
            while True:
                if not isinstance(chunk, (bytes, memoryview)):
                    chunk = chunk.encode(self.charset)
                await send({"type": "http.response.body", "body": chunk, "more_body": True})
                try:
                    chunk = await _next_segment(stream)
                except StopAsyncIteration:
                    break
            await send({"type": "http.response.body", "body": b"", "more_body": False})
        finally:
            await close_stream(stream)
