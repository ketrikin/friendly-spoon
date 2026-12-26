"""asyncio works, including asyncio.run()."""

import asyncio
import time


async def stir(name: str, seconds: float) -> str:
    print(f"{name}: started")
    await asyncio.sleep(seconds)
    print(f"{name}: done after {seconds}s")
    return name


async def main():
    start = time.perf_counter()
    async with asyncio.TaskGroup() as group:
        for name, seconds in [("soup", 1.2), ("tea", 0.4), ("porridge", 0.8)]:
            group.create_task(stir(name, seconds))
    print(f"All three took {time.perf_counter() - start:.1f}s together.")


if __name__ == "__main__":
    asyncio.run(main())
