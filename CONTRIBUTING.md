# Contributing to knowledge-core

Thank you for contributing to `@roleos/knowledge-core`!

## Development Setup

1. Clone the repository and install dependencies using the committed lockfile:

   ```bash
   npm ci
   ```

2. Run the verification suite (TypeScript type-checking and Vitest tests, including property-based fuzz tests):

   ```bash
   npm run check
   npm run build
   npm test
   ```

   Or run the combined verification script:

   ```bash
   npm run verify
   ```

3. If you add, remove, or reorganize modules across repository boundaries, verify the Atlas architecture map:

   ```bash
   npx --yes @dogfood-lab/atlas@1.28.0 check
   ```

## Pull Request Guidelines

- Keep changes focused and ensure `npm run check` passes with zero warnings or errors.
- Add or update unit and property-based tests in `test/` for any new or modified behavior.
- Never commit secrets, tokens, credentials, local machine paths, or personal information.
- Do not open security vulnerability reports as public issues; see [SECURITY.md](SECURITY.md) for private reporting.
