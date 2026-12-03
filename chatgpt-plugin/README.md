# BONAGO AI Trading — ChatGPT Plugin package

This package connects ChatGPT to the BONAGO Streamable HTTP MCP endpoint:
https://bonago-1.onrender.com/mcp

It includes a public read-only market discovery and analysis server plus a BONAGO workflow skill. It exposes no account-private information and no order execution tools.

## Submission

1. Deploy the BONAGO Render service and verify `/mcp` responds to MCP initialize and tools/list requests.
2. In the OpenAI Plugin Directory submission flow, choose **With MCP** and submit the remote HTTPS endpoint.
3. Use the package ZIP for the plugin's skills and metadata as directed by the portal.
4. Complete developer identity verification, privacy/terms review, automated checks, and OpenAI's review.
5. Publish the approved version to make it searchable in the universal directory.

The package does not include secrets. The MCP server is public and read-only, with server-side rate limiting.
