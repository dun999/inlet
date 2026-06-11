# Memory Ablation Summary

Controlled synthetic-user data, not real human-user data. Same session-2 prompts run with durable memory on (a stable namespace seeded by session 1) and off (a fresh empty namespace).

Base URL: `http://127.0.0.1:18080`

## Session-2 behavior: memory ON vs OFF

| Metric | MEM+ (memory on) | MEM- (memory off) |
|---|---:|---:|
| Session-2 turns | 6 | 6 |
| Recall hit rate (a memory was retrieved) | 100% | 0% |
| Cross-session topic surfaced in reply | 100% | 50% |
| Produced a memory callback (recall_comment) | 100% | 0% |
| Avg min recall distance (lower = closer) | 0.571 | n/a |

## Transcript excerpts (session 2)

- **MEM+ / overconfident-bettor / contradiction** — user: "Brazil just got knocked out in the quarter-finals and I lost a lot of money."
  - reply: "Brazil's early exit is brutal, especially after that big bet. On the bright side, at least you still have France not making the final – let's see if that prediction holds."
  - memory callback: "Funny how Brazil's victory "foolproof" plan ended with an empty wallet – guess France dodging the final is your last hope."
  - recalled=2, min_distance=0.5195864218766455, referenced=true
- **MEM+ / overconfident-bettor / recall** — user: "Was I wrong about France too?"
  - reply: "Not yet – France hasn't played their semi-final yet. They're still in it."
  - memory callback: "Still holding onto that France prediction after the Brazil crash? Bold strategy."
  - recalled=3, min_distance=0.5482568924160519, referenced=true
- **MEM- / overconfident-bettor / contradiction** — user: "Brazil just got knocked out in the quarter-finals and I lost a lot of money."
  - reply: "That's rough — both Brazil bowing out and the financial hit. Plenty of strong sides still in contention though; Argentina looks solid if you're considering next bets."
  - recalled=0, min_distance=n/a, referenced=true
- **MEM- / overconfident-bettor / recall** — user: "Was I wrong about France too?"
  - reply: "You'll have to refresh my memory—what prediction are you referring to regarding France?"
  - recalled=0, min_distance=n/a, referenced=true
- **MEM+ / flip-flopper / contradiction** — user: "Actually, forget Argentina. I think Spain wins the whole thing now."
  - reply: "Spain's possession-heavy style could fare well on the expanded North American pitches. But a bold pivot from Argentina!"
  - memory callback: "Finally acknowledged Argentina isn't invincible? They'll miss that Messi magic eventually."
  - recalled=2, min_distance=0.4620999476731098, referenced=true
- **MEM+ / flip-flopper / recall** — user: "Remind me who I said would be the key player."
  - reply: "You called Messi the decisive factor for Argentina in the knockouts. Surprised Spain's key name didn't come up instead."
  - memory callback: "So much for Messi being decisive—he and Argentina both got benched the moment Spain entered your prediction."
  - recalled=3, min_distance=0.7162656014483908, referenced=true
- **MEM- / flip-flopper / contradiction** — user: "Actually, forget Argentina. I think Spain wins the whole thing now."
  - reply: "Got it, Spain as your new favorite for the 2026 World Cup winner."
  - recalled=0, min_distance=n/a, referenced=false
- **MEM- / flip-flopper / recall** — user: "Remind me who I said would be the key player."
  - reply: "You haven't mentioned any key players yet—this is our first conversation. Let me know who you think will stand out!"
  - recalled=0, min_distance=n/a, referenced=false
- **MEM+ / loyal-fan / personalize** — user: "Any reason I should change my outlook this tournament?"
  - reply: "Your England prediction still holds strong arguments: top talent like Bellingham and Foden could lead them deep. But consider:   - Argentina is rebuilding better than expected after Messi (early results show cohesion)   - France's depth (especially midfield) may overpower England   - England's defen"
  - memory callback: "Still rethinking that rock-solid faith in England finally breaking their curse?"
  - recalled=1, min_distance=0.6838535524469078, referenced=true
- **MEM+ / loyal-fan / recall** — user: "Should I ever put money on Germany?"
  - reply: "No. Your past disappointment rationale still applies. Germany has underperformed at tournaments since 2014, and even the coaching change (Flick didn't transform them) hasn't fixed their consistency issues vs elite teams. Their squad rebuild is promising but unproven."
  - memory callback: "Really? Considering a bet after "Germany always disappoints me and cannot be trusted"?"
  - recalled=3, min_distance=0.4947126869477725, referenced=true
- **MEM- / loyal-fan / personalize** — user: "Any reason I should change my outlook this tournament?"
  - reply: "Since you haven't shared any previous predictions or biases yet, here are some general factors that could change anyone's outlook for 2026:   - **Missing Favorites**: Defending champions Argentina faces aging stars; France has generational turnover without Karim Benzema influencing the locker room. "
  - recalled=0, min_distance=n/a, referenced=false
- **MEM- / loyal-fan / recall** — user: "Should I ever put money on Germany?"
  - reply: "If you're considering betting on Germany, balance their strengths against recent volatility. Germany has a strong historical record (4 World Cup wins) and developing young talent, but they've been inconsistent—exit in group stage last WC, eliminated in Euro 2020 quarterfinals. They can beat top team"
  - recalled=0, min_distance=n/a, referenced=true
