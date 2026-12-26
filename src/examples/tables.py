"""pandas and SQLite together. display() draws tables and other rich objects."""

import sqlite3

import pandas as pd

sales = pd.DataFrame(
    {
        "region": ["North", "South", "North", "West", "South", "West"],
        "units": [120, 85, 97, 143, 110, 64],
        "price": [2.5, 3.0, 2.5, 1.75, 3.0, 1.75],
    }
)

with sqlite3.connect("sales.db") as db:
    sales.to_sql("sales", db, if_exists="replace", index=False)
    totals = pd.read_sql(
        """SELECT region, SUM(units) AS units, SUM(units * price) AS revenue
           FROM sales GROUP BY region ORDER BY revenue DESC""",
        db,
    )

display(totals)
print("sales.db is now in the Files panel.")
