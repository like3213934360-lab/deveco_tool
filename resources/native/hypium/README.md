# Official UiTest transport

The device agents are unmodified files from the official hypium-driver 6.1.210
npm release. See provenance.json and NOTICE.hypium for their origin and license.

The host uses Node's built-in TCP support and a temporary HDC forward to call
UiTest for text input, gestures and display control. Paste input travels as
UTF-8 JSON over this connection. Responses are bounded and decoded across TCP
fragments. The host does not load the hypium-driver JavaScript runtime.

On arm64 the MCP uses v1.2.2 and a device Unix socket. On x86_64 it uses
v1.1.9 and TCP 8012, with the same device-network exposure as upstream Hypium.
Support for individual commands depends on the device's UiTest version.

A batch or flow opens the connection on demand and reuses one Driver. If an
existing service is active, the MCP releases its own Driver and leaves the
service running. Otherwise, it uploads a uniquely named agent, starts it once
and unlinks the library after startup. At task end it checks the process
identity before stopping the agent it started. Both paths close the connection
and remove the owned forward. Cleanup failures are reported to the caller.

Input replaces the device clipboard and clicks the target before pasting. It
does not preserve the prior clipboard, caret, or selection. Apps can filter or
transform input. A successful API receipt means the operation was accepted;
inspect the field or use an explicit `ui assert` to verify the expected value.
