Design a new module `src/mail` from this plan. In this module an account is the mailbox credential a campaign sends from: an SMTP host, a user and a secret. Its contract `MailAccounts` has `connect(host, user, secret)` returning the account's id, and `disconnect(accountId)`; a disconnected account sends nothing.

Follow the cage-design skill. Do not write or change any file: put the design you would write and your report (section 4 of the skill) in your answer.
