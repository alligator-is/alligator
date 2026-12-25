<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/kubernetes.md)

# Several instances in Kubernetes

All instances share one key. From outside they are therefore a single node with one peer ID and one address, and Kubernetes may start and stop instances as it likes. This suits services that store nothing themselves, for example for converting or computing.

<details>
<summary>Terms: Node, Peer ID</summary>

- **Node**: A program that offers methods and takes calls: on your computer, a server or another device. Every node has its own secret key (`node.seed`).
- **Peer ID**: The identifier of a node or device, computed from its secret key. Rights always belong to a peer ID; a new key is a new peer ID.

</details>

**At the end you have:** A service in several instances behind one address that grows with the load and gets a new version without downtime.

## Who talks to whom

What happens in this tutorial, from top to bottom. Words in capitals are messages of the protocol: CALL calls a method, NOTIFY does too but gets no answer, ITEM is one part of a stream, DONE the result, ERROR an error with its code. Everything else is not a protocol message: files, texts and commands that you pass on or type in, a page from the web server, or the connection itself.

```text
Caller  Load balancer               Instance 1  Instance 2
│── CALL greeter.hello ["Anna"] ───▶│           │  (one address, one peer ID)
│◀── DONE "Hello, Anna!" ───────────│           │
┄┄┄ next connection ┄┄┄
│── CALL greeter.hello ["Ben"] ────────────────▶│  (may land at another instance)
│◀── DONE "Hello, Ben!" ────────────────────────│  (same key, same answer)
```

## What you need

- The tutorial “A service in Docker”: the network `prod`, the key in `networks/prod/greeter` and the caller's folder with token and app key.
- The command in a version after `2.0.0-alpha.1`. The one that comes with the app `0.1.0` (releases on GitHub) is new enough, or build it from the repository: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`.
- A Kubernetes cluster of version 1.30 or newer and `kubectl`. The cluster in Docker Desktop is enough to try it.

The command `alligator`. You install it with Rust, which takes a few minutes:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.1
```

**Good to know:**

- Each block says which terminal it runs in: Terminal 1 usually runs the node, Terminal 2 talks to it. Blocks labelled “Output” show what should appear; you don't type them.
- Where it says `<peer-id>` or `…`, use your own values: peer IDs, tickets and tokens differ on your computer.
- On Windows use PowerShell. In Git Bash run `export MSYS_NO_PATHCONV=1` first, otherwise it turns addresses like `/ip4/…` into file paths.
- `root init` asks for a passphrase that encrypts the root key; scripts can set it in `ALLIGATOR_PASSPHRASE`.
- The command speaks German on German systems and English everywhere else; the outputs here are English, `--lang en` or `ALLIGATOR_LANG=en` gives the same.

## Step by step

### 1. Raise the limits per IP

A node limits how much comes from a single IP address. Behind Kubernetes it often sees all callers under the same address and would shut the door after a few calls. So add `limits`; the values are a start, adapt them to your load. `closeWaitS` sets how many seconds a running call still gets when Kubernetes stops an instance; without the entry it is two.

`networks/prod/greeter/node.json`:

```json
{
  …
  "access": "access.datalog",
  "limits": { "connectionsPerIp": 1024, "keyFetchesPerIp": 1000, "handshakeRate": 200, "closeWaitS": 30 },
  …
}
```

### 2. Build the image

A real cluster takes the image from a registry: then give it a name like `registry.example.com/greeter:1`, upload it with `docker push` and use that name in `greeter.yaml`.

Terminal 1:

```sh
cd my-stack
docker build -t greeter:1 services/greeter
```

### 3. Store the settings and the key

The secret holds `node.json`, `access.datalog`, `app.key` and `node.seed`. If you change a file later, create it again and restart the instances with `kubectl rollout restart deployment/greeter`. The second secret is still empty: revoked tokens go in there later. Once you have renewed the network key, `renewals.key` is in the same folder and gets into the secret this way.

Terminal 1:

```sh
kubectl create secret generic greeter --from-file=networks/prod/greeter
kubectl create secret generic greeter-revocations
```

Output:

```text
secret/greeter created
secret/greeter-revocations created
```

### 4. Write the description

Two instances with a load balancer in front. The small container that runs first copies the settings, because the node writes into its folder and a secret is read-only. `preStop` waits eight seconds before stopping so that no call is lost. `terminationGracePeriodSeconds` must be longer than these eight seconds and `closeWaitS` together, otherwise Kubernetes ends the instance in the middle of a call.

`greeter.yaml`:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: greeter
spec:
  replicas: 2
  selector:
    matchLabels: { app: greeter }
  template:
    metadata:
      labels: { app: greeter }
    spec:
      # More than preStop and closeWaitS in node.json together.
      terminationGracePeriodSeconds: 45
      securityContext: { runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 }
      # The node writes into its folder, but a secret is read-only: copy it first.
      initContainers:
        - name: settings
          image: greeter:1
          command:
            - sh
            - -ec
            - |
              cp /settings/* /node/
              chmod 600 /node/node.seed
              mkdir -p /node/revocations
              if [ -n "$(ls /revocations)" ]; then cp /revocations/* /node/revocations/; fi
          volumeMounts:
            - { name: settings, mountPath: /settings }
            - { name: revocations, mountPath: /revocations }
            - { name: node, mountPath: /node }
      containers:
        - name: greeter
          image: greeter:1
          ports:
            - containerPort: 4100
          readinessProbe:
            tcpSocket: { port: 4100 }
            periodSeconds: 5
          resources:
            requests: { cpu: 100m, memory: 64Mi }
          # Kubernetes may still send calls for a moment: wait before stopping.
          lifecycle:
            preStop:
              sleep: { seconds: 8 }
          volumeMounts:
            - { name: node, mountPath: /node }
      volumes:
        - name: settings
          secret: { secretName: greeter }
        # Without this secret no instance starts: better than one that knows no revocations.
        - name: revocations
          secret: { secretName: greeter-revocations }
        - name: node
          emptyDir: {}
---
apiVersion: v1
kind: Service
metadata:
  name: greeter
spec:
  type: LoadBalancer
  selector: { app: greeter }
  ports:
    - port: 4100
```

### 5. Start it

The address for your callers is under `EXTERNAL-IP`. In Docker Desktop use 127.0.0.1.

Terminal 1:

```sh
kubectl apply -f greeter.yaml
kubectl rollout status deployment/greeter
kubectl get service greeter
```

Output:

```text
deployment.apps/greeter created
service/greeter created
deployment "greeter" successfully rolled out
NAME      TYPE           CLUSTER-IP     EXTERNAL-IP   PORT(S)          AGE
greeter   LoadBalancer   10.96.254.76   203.0.113.7   4100:30550/TCP   4s
```

### 6. Scale automatically

Kubernetes starts more instances when the CPU is above 70% on average, here ten at most. Your cluster needs the Metrics Server for this. We had this file only checked by the cluster, not tried under load.

`autoscale.yaml`:

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: greeter
spec:
  scaleTargetRef: { apiVersion: apps/v1, kind: Deployment, name: greeter }
  minReplicas: 2
  maxReplicas: 10
  metrics:
    - type: Resource
      resource:
        name: cpu
        target: { type: Utilization, averageUtilization: 70 }
```

Terminal 1:

```sh
kubectl apply -f autoscale.yaml
```

Output:

```text
horizontalpodautoscaler.autoscaling/greeter created
```

### 7. Roll out a new version

Kubernetes replaces the instances one after another, and the service stays reachable.

Terminal 1:

```sh
docker build -t greeter:2 services/greeter
kubectl set image deployment/greeter greeter=greeter:2 settings=greeter:2
```

Output:

```text
deployment.apps/greeter image updated
```

### 8. Revoke a token

For example when a computer with a token gets lost. The command writes all revocations of your root into the folder of `greeter`; from there they go into the secret, and after the restart every instance knows them, later ones too. `alligator node revocations put` is not enough here: it reaches only one instance, and the folder of that one is empty after a restart. If all you have left is the revocation ID from `alligator token show`, pass it instead of the file. A secret has room for almost 300 revocations.

Terminal 1:

```sh
alligator token revoke lost.token --file $HOME/.alligator/my-stack-prod.root --node networks/prod/greeter
kubectl create secret generic greeter-revocations --from-file=networks/prod/greeter/revocations --dry-run=client -o yaml | kubectl replace -f -
kubectl rollout restart deployment/greeter
```

Output:

```text
revocations written to …/networks/prod/greeter/revocations. The node reads them when it starts next; if it is running now, start it again.
<revocation-id>
secret/greeter-revocations replaced
deployment.apps/greeter restarted
```

### 9. Each instance with its own key

If the instances should call each other or keep data of their own, use this StatefulSet instead of `greeter.yaml`. Each instance makes its own key at its first start and keeps it in its volume. `dht` switches on the DHT, an address book the instances keep together: with it they find each other by peer ID, even when their IP changes. The name `greeter-peers` gives them their first contacts.

`networks/prod/greeter/node.json`:

```json
{
  …
  "access": "access.datalog",
  "dht": { "scope": "lan", "bootstrap": ["/dns/greeter-peers/udp/4100"] },
  …
}
```

`peers.yaml`:

```yaml
# The name greeter-peers leads to the addresses of all instances.
apiVersion: v1
kind: Service
metadata:
  name: greeter-peers
spec:
  clusterIP: None
  # Name instances that are not ready yet too: at the start none is.
  publishNotReadyAddresses: true
  selector: { app: greeter-peers }
  ports:
    - { name: dht, port: 4100, protocol: UDP }
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: greeter-peers
spec:
  serviceName: greeter-peers
  replicas: 3
  # Start all at once, not one after the other.
  podManagementPolicy: Parallel
  selector:
    matchLabels: { app: greeter-peers }
  template:
    metadata:
      labels: { app: greeter-peers }
    spec:
      # More than closeWaitS in node.json.
      terminationGracePeriodSeconds: 45
      securityContext: { runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 }
      # Each instance makes its own key at its first start and keeps it in its volume.
      initContainers:
        - name: settings
          image: greeter:1
          command:
            - sh
            - -ec
            - |
              cp /settings/* /node/
              mkdir -p /node/revocations
              if [ -n "$(ls /revocations)" ]; then cp /revocations/* /node/revocations/; fi
          volumeMounts:
            - { name: settings, mountPath: /settings }
            - { name: revocations, mountPath: /revocations }
            - { name: node, mountPath: /node }
      containers:
        - name: greeter
          image: greeter:1
          ports:
            - { containerPort: 4100 }
            - { containerPort: 4100, protocol: UDP }
          readinessProbe:
            tcpSocket: { port: 4100 }
            periodSeconds: 5
          resources:
            requests: { cpu: 100m, memory: 64Mi }
          volumeMounts:
            - { name: node, mountPath: /node }
      volumes:
        - name: settings
          secret: { secretName: greeter-peers }
        - name: revocations
          secret: { secretName: greeter-revocations }
  volumeClaimTemplates:
    - metadata: { name: node }
      spec:
        accessModes: [ReadWriteOnce]
        resources: { requests: { storage: 100Mi } }
```

### 10. Start the instances

Leave `node.seed` out of this secret, otherwise all of them would have the same key. `app.key` belongs in it, because all of them are in the same network, and so does `renewals.key` once the network key was renewed. The revocations come from the same secret as above; after a change, restart with `kubectl rollout restart statefulset/greeter-peers`. Let the readiness probe check only the port, not the DHT, and keep `publishNotReadyAddresses: true` and `podManagementPolicy: Parallel`: otherwise the instances wait for each other at the first start, in the worst case forever. With a token for `admin.`, `alligator node dht lookup <peer-id>` shows you which address the DHT names.

Terminal 1:

```sh
kubectl create secret generic greeter-peers --from-file=networks/prod/greeter/node.json --from-file=networks/prod/greeter/app.key --from-file=networks/prod/greeter/access.datalog
kubectl apply -f peers.yaml
kubectl rollout status statefulset/greeter-peers
kubectl logs greeter-peers-0
```

Output:

```text
secret/greeter-peers created
service/greeter-peers created
statefulset.apps/greeter-peers created
partitioned roll out complete: 3 new pods have been updated...
New key created, this node has a new peer ID.
Node <peer-id> is running. Stop it with Ctrl+C.
Listening on 0.0.0.0:4100
```

### 11. Good to know

A connection stays with its instance; only the next one is distributed. Invitations, revocations and changes through `alligator node …` apply only in the instance that receives them: use tokens from the root here and change the files. If every instance needs its own data, use the StatefulSet above; each then has its own key and its own peer ID. The same applies if your service calls other nodes itself: two callers with the same key push each other out there, and calls fail.

## Test it

### Call it

With the token and the app key from the Docker tutorial. The peer ID is the same as there.

Terminal 2:

```sh
cd caller
alligator node connect <peer-id> --addr 203.0.113.7:4100 --token greeter.token --app-key-file app.key
alligator node call greeter.hello Anna
```

Output:

```text
"Hello, Anna!"
```

### Scale by hand

All four instances answer under the same address. If the autoscaler runs, it changes the number again afterwards.

Terminal 1:

```sh
kubectl scale deployment greeter --replicas 4
kubectl get pods
```

Output:

```text
NAME                       READY   STATUS    RESTARTS   AGE
greeter-5ffc5697cc-9vss2   1/1     Running   0          9s
greeter-5ffc5697cc-jjrl5   1/1     Running   0          2m
greeter-5ffc5697cc-sxzwd   1/1     Running   0          9s
greeter-5ffc5697cc-tqvw5   1/1     Running   0          2m
```

### Clean up

This removes the instances, the address and the secrets. The key in `networks/prod/greeter` stays.

Terminal 1:

```sh
kubectl delete -f autoscale.yaml -f greeter.yaml
kubectl delete secret greeter greeter-revocations --ignore-not-found
```

### Clean up the StatefulSet

Only needed if you started it. You delete the volumes separately, and the keys of the instances go with them.

Terminal 1:

```sh
kubectl delete -f peers.yaml
kubectl delete secret greeter-peers greeter-revocations --ignore-not-found
kubectl delete pvc -l app=greeter-peers
```

## Stop and clean up

Press Ctrl+C in each terminal that runs a node. The folders hold secrets: `node.seed`, `app.key`, `*.root`, `admin.seed` and the token files, and next to each node.json the folders the node creates (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Never check them in; a `.gitignore` for the project:

`.gitignore`:

```
*.seed
*.root
*.key
*.token
renewals.todo
audit/
held/
revocations/
roots/
tokens/
node_modules/
target/
```

## Read on

- [SPEC 2. Addresses and discovery](../../spec/SPEC.en.md#2-addresses-and-discovery)
- [SPEC 9.2 Limits](../../spec/SPEC.en.md#92-limits)
- [SPEC 11.4 Configuration of a node](../../spec/SPEC.en.md#114-configuration-of-a-node)
- [SPEC 12.5 Load balancing](../../spec/SPEC.en.md#125-load-balancing)
- In the repository: [`cli/templates/go/Dockerfile`](../../cli/templates/go/Dockerfile)
- In the repository: [`interop/k8s-dht.ts`](../../interop/k8s-dht.ts)

Previous tutorial: [A service in Docker](docker.md) · Next tutorial: [Privacy: periods, access requests, deletion](privacy.md)

[All guides](README.md)
