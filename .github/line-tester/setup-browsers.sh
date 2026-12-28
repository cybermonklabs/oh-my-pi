#!/usr/bin/env bash
# A second account, and the browsers of the probe where both accounts can run them.
set -euo pipefail
sudo useradd -m -s /bin/bash bob
sudo install -d -o "$(id -un)" -m 0755 /opt/lt /opt/lt/bin /opt/lt/lib /srv/lt
[ -x "$PUPPETEER_EXECUTABLE_PATH" ]
cp -a "$(dirname "$PUPPETEER_EXECUTABLE_PATH")" /opt/lt/cft
cp -al /opt/lt/cft /opt/lt/lib/chromium
mv /opt/lt/lib/chromium/chrome /opt/lt/lib/chromium/chromium
chmod -R a+rX /opt/lt
# The second account cannot read the checkout.
install -m 0755 "$(dirname "$0")/relay.py" /opt/lt/relay.py
printf '#include <unistd.h>\nint main(int c, char **v) { v[0] = "/opt/lt/lib/chromium/chromium"; execv(v[0], v); return 127; }\n' > "$RUNNER_TEMP/launcher.c"
cc -o /opt/lt/bin/chromium "$RUNNER_TEMP/launcher.c"
# An Electron application, as a user has one: its own name, its own page.
ev=39.2.0
if curl -fsSL --retry 3 -o "$RUNNER_TEMP/electron.zip" "https://github.com/electron/electron/releases/download/v$ev/electron-v$ev-linux-x64.zip"; then
	mkdir -p /opt/lt/eapp
	unzip -q -d /opt/lt/eapp "$RUNNER_TEMP/electron.zip"
	mv /opt/lt/eapp/electron /opt/lt/eapp/notesapp
	mkdir -p /opt/lt/eapp/resources/app
	printf '{"name":"notesapp","main":"main.js"}\n' > /opt/lt/eapp/resources/app/package.json
	printf 'const { app, BrowserWindow } = require("electron");\napp.whenReady().then(() => new BrowserWindow({ width: 500, height: 400 }).loadURL("data:text/html,<title>" + (process.env.LT_TITLE || "none") + "</title>"));\n' > /opt/lt/eapp/resources/app/main.js
	chmod -R a+rX /opt/lt/eapp
else
	echo "::warning::no Electron $ev; that case will read UNKNOWN"
fi
Xvfb :99 -ac -screen 0 1280x900x24 -nolisten tcp > "$RUNNER_TEMP/xvfb.log" 2>&1 &
sleep 2
/opt/lt/cft/chrome --version
ls -l /opt/lt /opt/lt/bin
