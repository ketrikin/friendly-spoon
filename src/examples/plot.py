"""matplotlib and numpy download on their own the first time (about 10 MB)."""

import matplotlib.pyplot as plt
import numpy as np

x = np.linspace(0, 4 * np.pi, 600)

fig, (left, right) = plt.subplots(1, 2, figsize=(9, 3.5), layout="constrained")
for k in range(1, 5):
    left.plot(x, np.sin(k * x) / k, label=f"k = {k}")
left.set_title("sin(kx) / k")
left.legend()

rng = np.random.default_rng(1)
right.hist(rng.normal(size=5000), bins=50)
right.set_title("5000 normal samples")

plt.show()
