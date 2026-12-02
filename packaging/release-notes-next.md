<!-- mac2jb-update: {"build":551,"minimumBuild":406} -->

- update kaiHEN to 20261201.1, including support for the new sdcard/ release layout.
- new kaiHEN status on the home screen: shows the version that will be used and whether a newer release is out.
- new kaiHEN version option: Pinned (default) or Latest release. latest downloads the newest kaiHEN release from GitHub, checks it against its published SHA-256, and falls back to the pinned release if it can't be verified or prepared.
- update the kurumuz ns2jb host to 2da1fda3 (removes the old switch/ounceshell.nro when a newer one replaces it).
- update the Seedsow semi-untethered uploader to 2f35a79a: supports the kaiHEN 20261128.1+ SD card layout and keeps /kaihen/bootstrap.bin in place.
- the USB driver status is now color coded: ready, not loaded, restart needed or not installed.
- the startup update check shows in the "getting everything ready" text instead of a banner.
- tidier home screen: dropdowns fit their text and panels are evenly spaced.

known issue: with kaiHEN 20261127 or later, the Civilization VII path doesn't copy kaiHEN's shared libraries to the SD card, so the bundled homebrew may fail to load. copy the release's sdcard/ folder to the card's root to fix it.

thanks @ptichalouf for the kaiHEN, kurumuz host and Seedsow updates (#26, #27, #28).
