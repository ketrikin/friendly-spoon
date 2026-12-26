"""input() works: type your answers in the console."""

import random

secret = random.randint(1, 50)
print("I picked a number from 1 to 50.")

for attempt in range(1, 8):
    try:
        guess = int(input(f"Guess {attempt}: "))
    except ValueError:
        print("That is not a whole number.")
        continue
    if guess == secret:
        print(f"Yes! It took you {attempt}.")
        break
    print("Higher." if guess < secret else "Lower.")
else:
    print(f"Out of guesses. It was {secret}.")
