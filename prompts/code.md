Review this change for bugs that would cause wrong behavior in use. Give most attention to:

- Logic: wrong conditions, off-by-one and boundary cases, empty, null or zero values, type coercion.
- Failure handling: errors swallowed or lost, missing awaits, cleanup skipped on an error or early return.
- State: races between a check and its use, shared state changed across awaits, partial updates.
- Contracts: a changed signature, return value, default or format that its callers or stored data do not expect.
- Removed code: a guard, check or step whose removal lets something through.
