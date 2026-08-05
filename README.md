# CareLens Health LLM

CareLens is a local web app for medical triage support, disease-risk reasoning, medicine-safety guidance, and food/diet planning.

It is intentionally safety bounded:

- It does not provide a definitive diagnosis.
- It does not prescribe medicines or dosages.
- It escalates emergency red flags.
- It works without an API key using a local safety engine.
- If `OPENAI_API_KEY` is set, the backend asks an LLM for structured clinical-support output and still applies local red-flag checks.

## Run

```bash
npm start
```

Open `http://localhost:3000`.

## Optional LLM Setup

Create a local `.env` or set environment variables before starting the server:

```bash
set OPENAI_API_KEY=your_api_key_here
set OPENAI_MODEL=gpt-4.1-mini
npm start
```

Never paste API keys into the app UI. This prototype stores no assessments; requests are processed in memory.
