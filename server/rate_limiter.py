import asyncio
import time


# A token bucket limits how fast a program can send data.
#
# How it works:
#   - The bucket holds "available bytes".
#   - The bucket refills over time at a fixed rate (max_bits_per_second).
#   - When the program wants to send N bytes, it must first take N bytes
#     from the bucket. If the bucket does not have enough, the program
#     waits until more bytes arrive.
#
# Result: the long-term send rate is capped at max_bits_per_second,
# but short bursts up to the bucket size are allowed.
#
# If max_bits_per_second is None, the limit is turned off.
class TokenBucket:
    def __init__(self, max_bits_per_second: int | None, bucket_capacity_bytes: int = 32 * 1024):
        self._max_bits_per_second = max_bits_per_second
        self._bucket_capacity_bytes = bucket_capacity_bytes
        self._available_bytes = 0.0
        self._last_refill_time = time.monotonic()

    def _refill(self) -> None:
        if self._max_bits_per_second is None:
            return

        now = time.monotonic()
        elapsed_seconds = now - self._last_refill_time
        self._last_refill_time = now

        bytes_per_second = self._max_bits_per_second / 8
        
        # Token Bucket refill: Bₜ = min(C, Bₜ₋₁ + Δt × R)
        #
        # Bₜ   = current available bytes
        # Bₜ₋₁ = previously available bytes
        # C    = maximum bucket capacity (bytes)
        # Δt   = elapsed time (seconds)
        # R    = refill rate (bytes/second)
        self._available_bytes = min(
            self._bucket_capacity_bytes,
            self._available_bytes + elapsed_seconds * bytes_per_second,
        )

    async def consume(self, bytes_to_send: int) -> None:
        if self._max_bits_per_second is None:
            return

        while True:
            self._refill()
            if self._available_bytes >= bytes_to_send:
                self._available_bytes -= bytes_to_send
                return

            # Not enough bytes yet. Sleep until enough have arrived,
            # then try again (the loop handles small timing  errors).
            missing_bytes = bytes_to_send - self._available_bytes
            bytes_per_second = self._max_bits_per_second / 8
            await asyncio.sleep(missing_bytes / bytes_per_second)
            
    def set_rate(self, max_bits_per_second: int | None) -> None:
        if max_bits_per_second == self._max_bits_per_second:
            return
        
        # settle the time elapsed so far at the old rate, then switch
        self._refill()
        self._max_bits_per_second = max_bits_per_second
        self._last_refill_time = time.monotonic()
