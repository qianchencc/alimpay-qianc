# Qianc Maintenance Notes

This is the private Qianc maintenance branch of AliMPay.

## Upstream

- Repository: https://github.com/MiaM1ku/AliMPay
- Base commit: `ebf3b4c1ca39cac4854f534e9982d275d992f5fe`
- Keep the original repository configured as the `upstream` Git remote.

The upstream repository did not include a license at the base commit. Keep this
repository private and do not publish source or container images until reuse and
distribution permission is clarified with the upstream author.

## Qianc Changes

- Split Alipay account-log scans into three-minute windows with a page size of
  1,000 and bounded retries for transient response decompression failures.
- Prefer the merchant's exact requested amount for business QR orders. Allocate
  additional cent values only while the exact amount is reserved by another
  active order.
- Cover both behaviors with automated tests.

## Verification

Run the complete check before deployment:

```bash
bun install --frozen-lockfile
bun run check
```

Production currently builds this repository with Docker Compose. Runtime data,
the master key, Alipay credentials, merchant keys, and uploaded QR codes must
remain outside Git and must never be added to this repository.
