# Switchboard

## Setup
npm run up                 # Mongo, Redis, simulators (Docker)
npm run scaffold:install

## Run
npm run scaffold:server     # http://localhost:4000
npm run scaffold:web        # http://localhost:5173

## Check
npm run check               # level 1 only, stop dev server first
npm run check:full          # levels 1,2,3,5 (~4 min), writes CHECK_REPORT.json

See START_HERE.md, BRIEF.md, DECISIONS.md for details.
