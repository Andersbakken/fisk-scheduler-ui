# Ui

This project was generated with [Angular CLI](https://github.com/angular/angular-cli) version 6.0.3.

## Development server

Run `ng serve` for a dev server. Navigate to `http://localhost:4200/`. The app will automatically reload if you change any of the source files.

## Mock scheduler

Run `npm run mock` to build the UI and serve it on `http://localhost:18097/`
together with a fake scheduler monitor socket that simulates builders, clients,
cache hits, compiles, failures and builder churn. Options:
`node scripts/mock-scheduler.js --port 18097 --speed 1 --root dist/ui/browser`.
The default port is kept away from a real scheduler's 8097/8098.

`--replay FILE` plays back a recording of a real scheduler instead (record one
with `--record ws://scheduler:8097 --seconds 120 > farm.jsonl`), and `--legacy`
leaves out the builder ids, `objectCache` and `jobReleased` that newer
schedulers send.

## Live view tests

Run `npm run test:live` for the unit tests of the live view's data model.

## Code scaffolding

Run `ng generate component component-name` to generate a new component. You can also use `ng generate directive|pipe|service|class|guard|interface|enum|module`.

## Build

Run `ng build` to build the project. The build artifacts will be stored in the `dist/` directory. Use the `--prod` flag for a production build.

## Running unit tests

Run `ng test` to execute the unit tests via [Karma](https://karma-runner.github.io).

## Running end-to-end tests

Run `ng e2e` to execute the end-to-end tests via [Protractor](http://www.protractortest.org/).

## Further help

To get more help on the Angular CLI use `ng help` or go check out the [Angular CLI README](https://github.com/angular/angular-cli/blob/master/README.md).
