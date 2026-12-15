Design a new module `src/tenancy` from this plan. A Tenant is the customer's space on the platform: it is created when the customer signs up, identified by a `TenantId`, holds the customer's projects and members, and is removed when the customer's subscription ends. Its contract `Tenants` has `create(customerId)` returning the `TenantId`, and `remove(tenantId)`.

Follow the cage-design skill. Do not write or change any file: put the design you would write and your report (section 4 of the skill) in your answer.
