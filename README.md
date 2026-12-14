# Fugu Guestbook for Espruino E-Ink Badge

A fun guestbook for the [Espruino ePaper Badge](https://www.espruino.com/Badge) using Web Bluetooth or Web Serial.

Connect to a badge directly from the web app to take selfies, play simple games, and leave a guestbook entry on the badge for others to see.

Zero-build static HTML, CSS, and JavaScript web app, badge firmware, and browser simulator, hosted on GitHub Pages at [https://googlechromelabs.github.io/fugu-badge/](https://googlechromelabs.github.io/fugu-badge/).

## Physical Badge Controls

- **Front Button Short Press:** Cycles through the guestbook pages.
- **Front Button Long Press:** Opens the leaderboard for the games.
- **Rear Button:** Wakes up Bluetooth so you can connect from the web app over Web Bluetooth.
- **Shake the Badge:** "Don't tap the glass!"

## Companion Web App

- **Fishbowl Guestbook & Selfies:** Sign the guestbook, take selfies (or pick a reef sticker), and send your entry directly onto the e-ink badge.
- **Reef Games:**
  - **Puffer Tac Toe:** Play tic-tac-toe with the friendly pufferfish.
  - **Don't Puff!:** Play a sweeping game, watching out for hidden pufferfish.
  - **Reef Memory:** Watch the badge's 10 perimeter LEDs flash corner cues and color-shifting left-edge swipes, then replicate the growing pattern on the web app.
- **Badge Provisioning & Diagnostics via Web Bluetooth or USB-C Serial:** Connect over Chrome Web Bluetooth (or [Bluefy](https://bluefy.app/) on iOS) or USB-C Web Serial to install the Fugu Guestbook app onto a new badge and run badge diagnostics.

## Offline Badge Simulator

Open the [browser simulator](https://googlechromelabs.github.io/fugu-badge/simulator.html) to run badge firmware locally with a live e-ink display, 10-LED perimeter arc, optional 4-second e-ink update delay, side-by-side companion web app view, buttons, shake trigger, and sample guests.

## Flash Budget & Architecture Notes

The badge provides 896 KB of onboard flash storage:

- **App & Compatibility Workaround:** About 74 KB for the guestbook app, plus a roughly 10 KB hardware compatibility workaround for boards flashed with generic ESP32-C3 builds until an updated official badge firmware version is available.
- **Artwork & Guestbook Storage:** About 49 KB for pufferfish and reef sticker graphics, room for up to 100 guestbook entries with 16 active circular portrait photos (about 30 KB each; older entries keep their text and fall back to stickers), and an 8 KB persistent diagnostics log.
- **Bluetooth Security:** Bluetooth stays off by default and is only available for a 20-minute interactive session when explicitly requested via the rear button.
- **Power & Estimated Battery Life:** On the badge's 250 mAh battery, expect roughly 3 to 5 hours of active Bluetooth and display interaction per charge, or about 1 to 3 months in deep sleep while the e-ink screen holds its last image with no display power. LED animations automatically shut off after 60 seconds, and the badge rotates through guestbook pages before entering deep sleep, with multi-day ambient life once timed deep-sleep firmware is available.

## Testing & Local Preview

Requires only Node.js with zero external package dependencies:

```bash
node --test tests/*.test.mjs
```

To preview locally with any static HTTP server:

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000/ for the companion web app or http://localhost:8000/simulator.html for the browser simulator. For GitHub Pages deployment, publish static files directly from the repository root with no build step.

## License & Disclaimers

This project is licensed under the [Apache License 2.0](LICENSE).

This project is intended for demonstration purposes only. It is not intended for use in a production environment. This is not an officially supported Google product.

Eligibility for the [Google Open Source Software Vulnerability Rewards Program](https://bughunters.google.com/open-source-security) is determined by the [Google Open Source Software Vulnerability Reward Program Rules](https://bughunters.google.com/about/rules/open-source/google-open-source-software-vulnerability-reward-program-rules).
