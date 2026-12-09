---
"better-auth": patch
---

With `storeOTP: "encrypted"`, email OTP now rejects a stored code it cannot decrypt, such as one stored before encryption was turned on, as an invalid code. Before, the request failed with a server error.
