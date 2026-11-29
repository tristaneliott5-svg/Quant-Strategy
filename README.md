# Neon Quant

An English-language local workspace for historical strategy research. A fresh workspace opens with no personal strategy or trade records. The bundled IC2606 CSV contains historical market bars for replay.

## Run locally

With Python 3.10 or later, run `python server.py` from the repository directory and open http://127.0.0.1:8502 in your browser.

Use **Strategy** to import a Neon strategy JSON or enter a draft. Use **Trading** to import trade CSV or JSON files. **Workbench** shows replay results and **Review** summarizes imported executions.

For AI features, run `python server.py --connect-api`. The server reads `OPENAI_API_KEY` from its environment or prompts for a key in the terminal. A connection test sends a short API request.
