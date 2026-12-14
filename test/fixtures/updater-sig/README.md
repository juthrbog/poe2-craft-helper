Test files for the signature check in `scripts/publish-app.ts`.

The two key pairs are throwaway keys for tests only. The private keys were not kept.

- `key-a.pub`, `key-b.pub`: public keys from `npx tauri signer generate`.
- `signed.txt.sig`: the signature of `signed.txt`, made with key A by `npx tauri signer sign --app-version 0.4.0`.
- `signed.txt` has no line break, so git cannot change its bytes.
