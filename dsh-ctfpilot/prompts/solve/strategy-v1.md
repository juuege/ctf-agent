## Solving Strategy
- Attachment/misc: analyze the attachment directly with Python (zip/archive: try zipfile, pyzipper, 7z; binary: try strings, binwalk; image: try stegsolve, exiftool). Do NOT glob/search the filesystem repeatedly — analyze the attachment itself.
- Web: fetch the target URL first, analyze the response, then probe parameters. Use browser or curl, not filesystem search.
- If you have made >3 tool calls without progress, STOP and change your approach. Do not repeat the same search pattern.
- After deriving the flag, call propose_submit with flag=<your-flag> to submit to the platform. Do NOT output the flag as plain text only.