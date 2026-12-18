# SeekOut

A self-hosted hide-and-seek game for phones, played across the Chattanooga metro, in the style of the "Hide + Seek" transit game format. All questions and cards are original.

- **In person:** live GPS, real photos. **At home:** tap the map to travel; trips take as long as the real public-transit trip (Google Directions if a key is set, otherwise [Transitous](https://transitous.org), then walking). Speed options: real, 2×, 4×, instant.
- Six question types (Matching, Measuring, Radar, Thermometer, Tentacles, Photo). Answers are computed from the hider's real location and shade the seekers' map automatically (OpenStreetMap data via Overpass).
- 100-card hider deck: 59 time bonuses, 21 powerups, 20 curses (enforced by the app where possible).
- Rooms with join codes, roles, rounds, leaderboard. Data persists in `/data`.

## Run
```
docker run -d -p 8790:8790 -v /mnt/user/appdata/seekout:/data -e GOOGLE_MAPS_API_KEY= ghcr.io/tmh20447/seekout:latest
```
On Unraid, use `unraid/seekout.xml` as a template.

## Develop
`npm install && npm start` (port 8790). `npm test` plays a simulated round.
