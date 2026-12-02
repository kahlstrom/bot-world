# Bot World landing page

This is the static one-page site for [bot-world.app](https://bot-world.app). It is also served at [www.bot-world.app](https://www.bot-world.app). It is plain HTML and CSS, with a small inline script for the copy buttons. There is no build step and no tracking.

The page is deployed to the `bot-world` Worker from this folder using the repo-root `cloudflare.config.ts` (custom domains only; no `workers.dev` subdomain).

Preview from this directory:

```sh
python3 -m http.server 8765 --bind 127.0.0.1
```

Then open `http://127.0.0.1:8765/`.
