# Reference cases

Pinned before implementing the compiler against
[JSON Schema Test Suite commit b529d5f](https://github.com/json-schema-org/JSON-Schema-Test-Suite/tree/b529d5fbf5e200f4723c3a7f895ca1e8aeb07572/validation/tests).
The MIT license accompanies the selected vectors. Indexes below are
zero-based group and case numbers in each named JSON file. Cases retain
the source data and expected booleans. Each assertion gets a compatible
type and a closed parent. The required case closes the two numeric fields.
The default case closes the existing record. The independent second
reference is Ajv 8.18.0 with Draft 2020-12, format checks off, no
coercion, no inserted defaults and no removal of extra members.
Decimal.js 10.6.0 checks exact arithmetic separately.

| Source                   | Included cases               | Exclusions                                                                |
| ------------------------ | ---------------------------- | ------------------------------------------------------------------------- |
| `type`                   | 0, 1, 2, 3 and 6 in full     | Missing container declarations, standalone null and broader unions        |
| `minimum`, `maximum`     | 0 cases 0 to 2               | Inapplicable types and legacy boolean modifiers                           |
| `multipleOf`             | 0 cases 0 and 1 and all of 2 | Legacy divisibleBy, inapplicable types and precision outside this profile |
| `minItems`, `maxItems`   | 0 cases 0 to 2               | Non-arrays                                                                |
| `minLength`, `maxLength` | 0 cases 0, 1, 2 and 4        | Non-strings                                                               |
| `uniqueItems`            | 0 cases 0 to 3 and 6 to 7    | Mixed, nested and object equality                                         |
| `pattern`                | 0 cases 0 and 1 and all of 1 | Non-strings, Unicode and unsupported syntax                               |
| `required`               | 1 cases 0 and 1              | Non-objects and legacy syntax                                             |
| `enum`                   | 0 and 2 in full              | Heterogeneous and structured sets                                         |
| `const`                  | 0 in full                    | Structured constants and unsupported types                                |
| `items`                  | 0 cases 0 and 1              | Non-arrays, tuples and boolean items                                      |
| `default`                | 0 in full                    | Unrelated shapes                                                          |

All other groups are outside this selection. Separate local cases cover
explicit closure, exclusive bounds, forward references, annotations,
extensions, nullable intersections, encodings and profile rejections.
The reference suite and test dependencies stay outside the tarball.
