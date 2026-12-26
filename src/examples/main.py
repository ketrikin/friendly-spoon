"""Welcome! Press Run (or Ctrl+Enter) to run this file.

This is CPython, running inside your browser tab. Files are saved in this
browser. The console on the right shares this file's variables afterwards.
"""

import sys
from collections import Counter
from dataclasses import dataclass


@dataclass
class Spoon:
    material: str
    friendly: bool = True

    def greet(self, name: str) -> str:
        return f"Hello {name}, I am a {self.material} spoon."


print("Python", sys.version.split()[0])
print(Spoon("wooden").greet("there"))

letters = Counter("a friendly spoon stirs the soup").most_common(4)
for letter, count in letters:
    print(f"{letter!r:>4} {'▇' * count} {count}")
