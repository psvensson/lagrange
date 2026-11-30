# lagrange-endpoint-sync-controller Chart

This chart deploys a Kubernetes-side endpoint sync controller that projects
Lagrange `service_endpoints` metadata into native Kubernetes objects.

## Runtime entrypoint

Your container image should start:

```bash
node scripts/start-endpoint-sync-controller.js
```

The script reads endpoint-sync env vars plus in-cluster service account
credentials for Kubernetes API access.

If your image does not define this as the default entrypoint, set:

- `controller.command[0]=node`
- `controller.command[1]=scripts/start-endpoint-sync-controller.js`

## Required deployment configuration

- `image.repository` and `image.tag`: your own controller build; the defaults
  are a placeholder and no controller image is published by the release pipeline.
- `source.adminStreamUrl`: a reachable admin source. The default loopback URL
  points into the controller Pod, not into a separate Lagrange node Pod. The
  node chart intentionally keeps admin on loopback and creates no external
  authenticated admin ingress.

A successful `helm template` only verifies rendering. This chart does not
create the missing admin access path. Its metrics Service also does not imply
an active endpoint: the current controller entrypoint does not start a metrics
HTTP server.

## Optional secret

The source client can forward a bearer token to an independently configured
access proxy. The Lagrange admin listener itself has no bearer-token handshake;
creating this Secret does not secure or expose it. If your access path validates
a token, create a Secret and point the chart values at it:

```bash
kubectl -n endpoint-sync create secret generic endpoint-sync-auth \
  --from-literal=token='<token>'
```

Then set:

- `source.auth.existingSecret.name=endpoint-sync-auth`
- `source.auth.existingSecret.tokenKey=token`
