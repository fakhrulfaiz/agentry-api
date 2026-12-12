# Where handed-over files are kept

When an agent hands a file over (the file cards in a chat), the API copies it aside. It still opens after the sandbox or working folder is gone, and deleting the chat deletes the copy. The live file is always read first. Files over 100 MB, and files only mentioned in text, are not copied.

**By default** the copies are in `<workspaces>/.kept/` (`~/agentry-workspaces/.kept/`). Nothing to set up.

**In S3 (SeaweedFS or any compatible store)**, set in `.env` and restart:

```bash
SEAWEEDFS_ENDPOINT=http://127.0.0.1:8333
SEAWEEDFS_BUCKET=agentry
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
```

A SeaweedFS on this machine (the bucket must be created once). It accepts any keys unless you give it an S3 config, so keep it bound to 127.0.0.1:

```bash
docker run -d --name agentry-s3 --restart unless-stopped -p 127.0.0.1:8333:8333 -v agentry-s3:/data chrislusf/seaweedfs server -s3 -dir=/data
curl -X PUT http://127.0.0.1:8333/agentry
```

- Copies made before the switch stay in the folder and are no longer read. Copy `.kept/sessions/` into the bucket to carry them over.
- The released Docker image does not include `@aws-sdk/client-s3`; S3 needs it installed beside the plugin.
- Test against a real store: `AGENTRY_TEST_S3=http://127.0.0.1:8333 pnpm exec vitest run tests/s3-live.spec.ts` (needs a bucket `kept`).
