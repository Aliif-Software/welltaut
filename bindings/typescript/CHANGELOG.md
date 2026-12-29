# WellTaut Blood release notes

## 0.0.1

- Introduces the Blood calculation engine with a versioned native and WebAssembly session ABI.
- Provides the WellTaut 0.3.0 package interfaces in ESM and CommonJS. The worker entry uses a static WebAssembly import.
- Preserves the state V2 format and includes the later graph prefix, legacy migration and hidden async validation fixes from 0.3.1.
- Visits derived commands depth first, so descendants observe the same staged values and order as the reference engine.
- Adds a compact `cell` query for direct and staged reads, with separate states for absent, unset, null and failed fields.
- Exposes the shared command limit, validator-name normalization and single-ticket validation queries to callback hosts.
