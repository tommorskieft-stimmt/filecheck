# Maakt een nep history.csv met 6 weken werkdagen, om de voorspelling te testen.
import math, random, sys
from datetime import datetime, timedelta
random.seed(1)
out = sys.argv[1] if len(sys.argv) > 1 else 'test/history.csv'
peak = {0: 260, 1: 330, 2: 250, 3: 330, 4: 120}   # ma t/m vr, piekvertraging in seconden
rows = []
start = datetime(2026, 11, 5)
for d in range(42):
    day = start + timedelta(days=d)
    if day.weekday() > 4: continue
    for m in range(5*60, 9*60+1, 5):                 # 5:00 tot 9:00 UTC (6:00 tot 10:00 lokaal)
        local_min = m + 60
        center = 7*60+55 + random.gauss(0, 6)
        delay = peak[day.weekday()] * math.exp(-((local_min - center) / 22) ** 2) + random.uniform(0, 25)
        t = day + timedelta(minutes=m)
        rows.append(f"{t:%Y-%m-%dT%H:%M:00Z},{delay:.1f},{340+delay:.1f},9")
open(out, 'w').write('measuredAt,delaySec,currentSec,measuredSegments\n' + '\n'.join(rows) + '\n')
print(len(rows), 'metingen')
