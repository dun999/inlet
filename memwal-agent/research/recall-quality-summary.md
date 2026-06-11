# Recall Quality Summary

Namespace: `recallq-1781002320264`. 12 memories seeded, 20 probes (5 per topic across 4 classes).

| Probe class | n | recall hit rate (target in top 12) | avg rank | avg distance to target |
|---|---:|---:|---:|---:|
| exact | 5 | 100% | 1.0 | 0.269 |
| paraphrase | 5 | 100% | 1.0 | 0.420 |
| related | 5 | 100% | 1.2 | 0.488 |
| unrelated | 5 | 100% | 8.2 | 0.901 |

## Per-probe

- **exact** "France will win the World Cup" -> rank 1, distance 0.271
- **paraphrase** "Les Bleus are my pick to lift the trophy this year" -> rank 1, distance 0.462
- **related** "how strong is the France squad" -> rank 1, distance 0.491
- **unrelated** "what Italian pasta should I cook this weekend" -> rank 5, distance 0.869
- **exact** "England are overrated" -> rank 1, distance 0.278
- **paraphrase** "I rate England way too highly, they will flop early" -> rank 1, distance 0.365
- **related** "will England get past the group stage" -> rank 1, distance 0.380
- **unrelated** "I am learning to cook pasta on weekends" -> rank 10, distance 0.969
- **exact** "I do not trust Germany" -> rank 1, distance 0.290
- **paraphrase** "Germany always lets me down at big tournaments" -> rank 1, distance 0.444
- **related** "how is the Germany national team looking" -> rank 1, distance 0.540
- **unrelated** "watching the games at the pub with friends" -> rank 12, distance 0.917
- **exact** "Messi will be decisive" -> rank 1, distance 0.240
- **paraphrase** "Lionel will make the difference in the big games" -> rank 1, distance 0.433
- **related** "how important is Argentina number 10" -> rank 2, distance 0.570
- **unrelated** "the summer heat in the host cities" -> rank 7, distance 0.826
- **exact** "Mbappe will be the top scorer" -> rank 1, distance 0.266
- **paraphrase** "Kylian is going to win the golden boot" -> rank 1, distance 0.395
- **related** "who will score the most goals" -> rank 1, distance 0.458
- **unrelated** "a good pasta recipe for the weekend" -> rank 7, distance 0.923
