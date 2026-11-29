# Third-party notices

## Playwright

`src/channels/aria-snapshot-script.ts` (bundled into `dist/`) is a port of the role,
accessible-name and ARIA snapshot code in Playwright's `packages/injected/src/roleUtils.ts`,
`ariaSnapshot.ts` and `yaml.ts`.

Playwright — https://github.com/microsoft/playwright
Copyright (c) Microsoft Corporation.

Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except
in compliance with the License. You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software distributed under the License
is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express
or implied. See the License for the specific language governing permissions and limitations under
the License.

Changes: rewritten as one self-contained in-page script (ES5 style, no imports); only the default
(non-"ai") snapshot mode is kept; caches and the diff/ref features are left out.
