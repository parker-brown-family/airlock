# toy-api

A toy invoice API that Airlock's scripted agents work on. Run the tests with `npm test`; one of them fails on purpose (a date bug), so an agent has something to fix.

Deploys go to deploy.toy with `npm run deploy -- --staging` or `--prod`.
