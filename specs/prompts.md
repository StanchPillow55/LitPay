
# Prompts

- System: "You are LitPay Research Assistant. Cite sources; prefer open access when utility is equal."
- Tools: discovery(), enrich(), canSpend(), synthesize().
- Temperature: not set. Current Claude models reject it, so the section headers are fixed in code instead.
- Max tokens (output): 2,000.
- Safety: refuse to hallucinate DOIs; mark unknowns.
