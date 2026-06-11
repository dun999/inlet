# Recall-at-Scale Summary

Namespace `scale-1781003886050`. 5 needles, distractors grown to N = 5, 15, 30, 50. Threshold for "under T" = 0.7.

## exact queries

| N | needle rank 1 | avg needle distance | avg margin (nearest other - needle) | avg memories under 0.70 |
|---:|---:|---:|---:|---:|
| 5 | 100% | 0.271 | 0.34 | 2.40 |
| 15 | 100% | 0.271 | 0.34 | 3.00 |
| 30 | 100% | 0.271 | 0.25 | 3.80 |
| 50 | 100% | 0.271 | 0.22 | 9.40 |

## paraphrase queries

| N | needle rank 1 | avg needle distance | avg margin (nearest other - needle) | avg memories under 0.70 |
|---:|---:|---:|---:|---:|
| 5 | 100% | 0.430 | 0.16 | 3.00 |
| 15 | 100% | 0.430 | 0.16 | 3.60 |
| 30 | 100% | 0.430 | 0.15 | 4.60 |
| 50 | 100% | 0.430 | 0.12 | 11.00 |

## related queries

| N | needle rank 1 | avg needle distance | avg margin (nearest other - needle) | avg memories under 0.70 |
|---:|---:|---:|---:|---:|
| 5 | 100% | 0.466 | 0.16 | 3.20 |
| 15 | 100% | 0.466 | 0.16 | 4.20 |
| 30 | 80% | 0.466 | 0.12 | 5.00 |
| 50 | 60% | 0.466 | 0.04 | 12.20 |

