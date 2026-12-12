# Backup and restore

`scripts/backup.sh` writes `~/agentry-backups/<time>/` and keeps the 7 newest. It holds your keys, so it is readable only by you. A copy on the same disk does not survive a disk failure: copy the folder somewhere else.

| File | Holds |
| --- | --- |
| `agentry.dump`, `agentry_sandbox.dump` | Postgres: chats' index, agents, bots, Vault (sealed), schedules, cards; sandbox records |
| `dsh.tar.gz` | chat logs, skills, attachments, settings, model keys (`~/.dsh`) |
| `published.tar.gz`, `kept.tar.gz` | published sites; copies of files agents handed over |
| `api.env`, `web.env.local`, `web-data.tar.gz` | keys and web settings. `AGENTRY_SECRETS_KEY` in `api.env` opens the Vault: without it the saved keys are lost |
| `workspaces.tar.gz` | only with `--workspaces`: chats' working folders |

Not included: sandbox disks (Docker volumes) and snapshots.

## Restore

Stop the API and web first. In the backup folder:

```bash
docker exec -i agentry-postgres pg_restore -U agentry -d agentry --clean --if-exists < agentry.dump
docker exec -i agentry-postgres pg_restore -U agentry -d agentry_sandbox --clean --if-exists < agentry_sandbox.dump
mkdir -p ~/.dsh && tar -xzf dsh.tar.gz -C ~/.dsh
cp api.env ~/code/dsh-agents-api/.env && cp web.env.local ~/code/agentry-web/.env.local
tar -xzf published.tar.gz -C ~/agentry-workspaces
[ -f kept.tar.gz ] && tar -xzf kept.tar.gz -C ~/agentry-workspaces
```

## Every night

```bash
(crontab -l 2>/dev/null; echo '0 2 * * * $HOME/code/dsh-agents-api/scripts/backup.sh >/dev/null') | crontab -
```

WSL runs cron only while it is up and the cron service is started.
