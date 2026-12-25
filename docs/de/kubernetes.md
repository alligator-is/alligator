<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/kubernetes.md)

# Mehrere Instanzen in Kubernetes

Alle Instanzen teilen sich einen Schlüssel. Nach außen sind sie dadurch ein einziger Knoten mit einer Peer-ID und einer Adresse, und Kubernetes darf Instanzen starten und beenden, wie es will. Das passt für Services, die nichts bei sich speichern, zum Beispiel zum Umwandeln oder Rechnen.

<details>
<summary>Begriffe: Knoten, Peer-ID</summary>

- **Knoten**: Ein Programm, das Methoden anbietet und Aufrufe annimmt: auf deinem Rechner, einem Server oder einem anderen Gerät. Jeder Knoten hat einen eigenen geheimen Schlüssel (`node.seed`).
- **Peer-ID**: Die Kennung eines Knotens oder Geräts, berechnet aus seinem geheimen Schlüssel. Rechte gehören immer zu einer Peer-ID; ein neuer Schlüssel ist eine neue Peer-ID.

</details>

**Am Ende hast du:** Einen Service in mehreren Instanzen hinter einer Adresse, der mit der Last wächst und ohne Unterbrechung eine neue Version bekommt.

## Wer mit wem spricht

Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.

```text
Aufrufer  Load Balancer             Instanz 1  Instanz 2
│── CALL greeter.hello ["Anna"] ───▶│          │  (eine Adresse, eine Peer-ID)
│◀── DONE "Hello, Anna!" ───────────│          │
┄┄┄ nächste Verbindung ┄┄┄
│── CALL greeter.hello ["Ben"] ───────────────▶│  (landet vielleicht bei einer anderen Instanz)
│◀── DONE "Hello, Ben!" ───────────────────────│  (derselbe Schlüssel, dieselbe Antwort)
```

## Was du brauchst

- Die Anleitung „Ein Service in Docker“: das Netz `prod`, den Schlüssel in `networks/prod/greeter` und den Ordner des Aufrufers mit Token und App-Key.
- Den Befehl in einer Version nach `2.0.0-alpha.1`. Der Befehl aus der App `0.1.0` (Releases auf GitHub) ist neu genug, oder du baust ihn aus dem Repository: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`.
- Einen Kubernetes-Cluster ab Version 1.30 und `kubectl`. Zum Ausprobieren reicht der Cluster in Docker Desktop.

Den Befehl `alligator`. Du installierst ihn mit Rust, das dauert ein paar Minuten:

Shell:

```sh
cargo install alligator-is-cli@2.0.0-alpha.1
```

**Gut zu wissen:**

- Jeder Block sagt, in welchem Terminal er läuft: Terminal 1 führt meist den Knoten aus, Terminal 2 spricht mit ihm. Blöcke „Ausgabe“ zeigen, was erscheinen sollte; die tippst du nicht ab.
- Wo `<peer-id>` oder `…` steht, setzt du deine Werte ein: Peer-IDs, Tickets und Tokens sind auf deinem Rechner andere.
- Unter Windows nimmst du PowerShell. In Git Bash zuerst `export MSYS_NO_PATHCONV=1`, sonst macht es aus Adressen wie `/ip4/…` Dateipfade.
- `root init` fragt nach einer Passphrase, die den Root-Schlüssel verschlüsselt; Skripte setzen sie in `ALLIGATOR_PASSPHRASE`.
- Der Befehl antwortet auf deutschen Systemen deutsch, sonst englisch. Die Ausgaben hier sind englisch; mit `--lang en` oder `ALLIGATOR_LANG=en` bekommst du dieselben (Rückfragen beantwortest du dann mit `y` statt `j`).

## Schritt für Schritt

### 1. Die Grenzen pro IP erhöhen

Ein Knoten begrenzt, wie viel von einer einzelnen IP-Adresse kommt. Hinter Kubernetes sieht er oft alle Aufrufer unter derselben Adresse und würde nach wenigen Aufrufen dichtmachen. Ergänze deshalb `limits`; die Werte sind ein Anfang, passe sie an deine Last an. `closeWaitS` legt fest, wie viele Sekunden ein laufender Aufruf noch bekommt, wenn Kubernetes eine Instanz beendet; ohne den Eintrag sind es zwei.

`networks/prod/greeter/node.json`:

```json
{
  …
  "access": "access.datalog",
  "limits": { "connectionsPerIp": 1024, "keyFetchesPerIp": 1000, "handshakeRate": 200, "closeWaitS": 30 },
  …
}
```

### 2. Das Image bauen

Ein echter Cluster holt das Image aus einer Registry: Gib ihm dann einen Namen wie `registry.example.com/greeter:1`, lade es mit `docker push` hoch und trage den Namen in `greeter.yaml` ein.

Terminal 1:

```sh
cd my-stack
docker build -t greeter:1 services/greeter
```

### 3. Einstellungen und Schlüssel hinterlegen

Das Secret enthält `node.json`, `access.datalog`, `app.key` und `node.seed`. Änderst du später eine Datei, legst du es neu an und startest die Instanzen mit `kubectl rollout restart deployment/greeter` neu. Das zweite Secret ist noch leer: Dort kommen später widerrufene Tokens hinein. Hast du den Netzschlüssel erneuert, liegt `renewals.key` im selben Ordner und kommt so mit ins Secret.

Terminal 1:

```sh
kubectl create secret generic greeter --from-file=networks/prod/greeter
kubectl create secret generic greeter-revocations
```

Ausgabe:

```text
secret/greeter created
secret/greeter-revocations created
```

### 4. Die Beschreibung schreiben

Zwei Instanzen, davor ein Load Balancer. Der kleine Vorlauf-Container kopiert die Einstellungen, weil der Knoten in seinen Ordner schreibt und ein Secret nur lesbar ist. `preStop` wartet acht Sekunden vor dem Beenden, damit kein Aufruf verloren geht. `terminationGracePeriodSeconds` muss länger sein als diese acht Sekunden und `closeWaitS` zusammen, sonst beendet Kubernetes die Instanz mitten in einem Aufruf.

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

### 5. Starten

Unter `EXTERNAL-IP` steht die Adresse für deine Aufrufer. In Docker Desktop nimmst du 127.0.0.1.

Terminal 1:

```sh
kubectl apply -f greeter.yaml
kubectl rollout status deployment/greeter
kubectl get service greeter
```

Ausgabe:

```text
deployment.apps/greeter created
service/greeter created
deployment "greeter" successfully rolled out
NAME      TYPE           CLUSTER-IP     EXTERNAL-IP   PORT(S)          AGE
greeter   LoadBalancer   10.96.254.76   203.0.113.7   4100:30550/TCP   4s
```

### 6. Automatisch skalieren

Kubernetes startet weitere Instanzen, wenn die CPU im Mittel über 70 % liegt, hier höchstens zehn. Dein Cluster braucht dafür den Metrics Server. Diese Datei haben wir nur vom Cluster prüfen lassen, nicht unter Last ausprobiert.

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

Ausgabe:

```text
horizontalpodautoscaler.autoscaling/greeter created
```

### 7. Eine neue Version ausrollen

Kubernetes tauscht die Instanzen nacheinander aus, der Service bleibt dabei erreichbar.

Terminal 1:

```sh
docker build -t greeter:2 services/greeter
kubectl set image deployment/greeter greeter=greeter:2 settings=greeter:2
```

Ausgabe:

```text
deployment.apps/greeter image updated
```

### 8. Ein Token widerrufen

Zum Beispiel, wenn ein Rechner mit einem Token verloren geht. Der Befehl schreibt alle Widerrufe deines Roots in den Ordner von `greeter`; von dort kommen sie ins Secret, und nach dem Neustart kennt sie jede Instanz, auch jede spätere. `alligator node revocations put` reicht hier nicht: Es erreicht nur eine Instanz, und deren Ordner ist nach einem Neustart leer. Hast du nur noch die Revocation-ID aus `alligator token show`, gib sie statt der Datei an. In ein Secret passen knapp 300 Widerrufe.

Terminal 1:

```sh
alligator token revoke lost.token --file $HOME/.alligator/my-stack-prod.root --node networks/prod/greeter
kubectl create secret generic greeter-revocations --from-file=networks/prod/greeter/revocations --dry-run=client -o yaml | kubectl replace -f -
kubectl rollout restart deployment/greeter
```

Ausgabe:

```text
revocations written to …/networks/prod/greeter/revocations. The node reads them when it starts next; if it is running now, start it again.
<revocation-id>
secret/greeter-revocations replaced
deployment.apps/greeter restarted
```

### 9. Jede Instanz mit eigenem Schlüssel

Sollen sich die Instanzen gegenseitig aufrufen oder eigene Daten behalten, dann nimm statt `greeter.yaml` dieses StatefulSet. Jede Instanz macht sich beim ersten Start einen eigenen Schlüssel und behält ihn in ihrem Volume. `dht` schaltet die DHT ein, ein gemeinsames Adressbuch der Instanzen: Damit finden sie einander über die Peer-ID, auch wenn sich ihre IP ändert. Die ersten Kontakte nennt ihnen der Name `greeter-peers`.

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

### 10. Die Instanzen starten

Nimm `node.seed` nicht in dieses Secret, sonst hätten alle denselben Schlüssel. `app.key` gehört hinein, denn alle sind im selben Netz, und nach einer Erneuerung des Netzschlüssels ebenso `renewals.key`. Die Widerrufe kommen aus demselben Secret wie oben; nach einer Änderung startest du mit `kubectl rollout restart statefulset/greeter-peers` neu. Prüfe für die Bereitschaft nur den Port, nicht die DHT, und lass `publishNotReadyAddresses: true` und `podManagementPolicy: Parallel` stehen: Sonst warten die Instanzen beim ersten Start aufeinander, im schlimmsten Fall für immer. Mit einem Token für `admin.` zeigt dir `alligator node dht lookup <peer-id>`, welche Adresse die DHT nennt.

Terminal 1:

```sh
kubectl create secret generic greeter-peers --from-file=networks/prod/greeter/node.json --from-file=networks/prod/greeter/app.key --from-file=networks/prod/greeter/access.datalog
kubectl apply -f peers.yaml
kubectl rollout status statefulset/greeter-peers
kubectl logs greeter-peers-0
```

Ausgabe:

```text
secret/greeter-peers created
service/greeter-peers created
statefulset.apps/greeter-peers created
partitioned roll out complete: 3 new pods have been updated...
New key created, this node has a new peer ID.
Node <peer-id> is running. Stop it with Ctrl+C.
Listening on 0.0.0.0:4100
```

### 11. Gut zu wissen

Eine Verbindung bleibt bei ihrer Instanz; verteilt wird erst bei der nächsten. Einladungen, Widerrufe und Änderungen über `alligator node …` gelten nur in der Instanz, die sie bekommt: Nimm hier Tokens vom Root und ändere die Dateien. Braucht jede Instanz eigene Daten, dann nimm das StatefulSet von oben; jede hat dann einen eigenen Schlüssel und eine eigene Peer-ID. Das gilt auch, wenn dein Service selbst andere Knoten aufruft: Zwei Aufrufer mit demselben Schlüssel verdrängen sich dort gegenseitig, und Aufrufe scheitern.

## Ausprobieren

### Aufrufen

Mit dem Token und dem App-Key aus der Docker-Anleitung. Die Peer-ID ist dieselbe wie dort.

Terminal 2:

```sh
cd caller
alligator node connect <peer-id> --addr 203.0.113.7:4100 --token greeter.token --app-key-file app.key
alligator node call greeter.hello Anna
```

Ausgabe:

```text
"Hello, Anna!"
```

### Von Hand skalieren

Alle vier Instanzen antworten unter derselben Adresse. Läuft der Autoscaler, ändert er die Anzahl danach wieder.

Terminal 1:

```sh
kubectl scale deployment greeter --replicas 4
kubectl get pods
```

Ausgabe:

```text
NAME                       READY   STATUS    RESTARTS   AGE
greeter-5ffc5697cc-9vss2   1/1     Running   0          9s
greeter-5ffc5697cc-jjrl5   1/1     Running   0          2m
greeter-5ffc5697cc-sxzwd   1/1     Running   0          9s
greeter-5ffc5697cc-tqvw5   1/1     Running   0          2m
```

### Aufräumen

Damit verschwinden die Instanzen, die Adresse und die Secrets. Der Schlüssel in `networks/prod/greeter` bleibt.

Terminal 1:

```sh
kubectl delete -f autoscale.yaml -f greeter.yaml
kubectl delete secret greeter greeter-revocations --ignore-not-found
```

### Das StatefulSet aufräumen

Nur nötig, wenn du es gestartet hast. Die Volumes löschst du einzeln, und mit ihnen verschwinden die Schlüssel der Instanzen.

Terminal 1:

```sh
kubectl delete -f peers.yaml
kubectl delete secret greeter-peers greeter-revocations --ignore-not-found
kubectl delete pvc -l app=greeter-peers
```

## Beenden und aufräumen

Drücke Strg+C in jedem Terminal, in dem ein Knoten läuft. Die Ordner enthalten Geheimnisse: `node.seed`, `app.key`, `*.root`, `admin.seed` und die Token-Dateien, dazu neben jeder node.json die Ordner, die der Knoten anlegt (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Checke sie nie ein; eine `.gitignore` für das Projekt:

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

## Weiterlesen

- [SPEC 2. Adressen und Discovery](../../spec/SPEC.md#2-adressen-und-discovery)
- [SPEC 9.2 Grenzen](../../spec/SPEC.md#92-grenzen)
- [SPEC 11.4 Konfiguration eines Knotens](../../spec/SPEC.md#114-konfiguration-eines-knotens)
- [SPEC 12.5 Lastverteilung](../../spec/SPEC.md#125-lastverteilung)
- Im Repository: [`cli/templates/go/Dockerfile`](../../cli/templates/go/Dockerfile)
- Im Repository: [`interop/k8s-dht.ts`](../../interop/k8s-dht.ts)

Vorherige Anleitung: [Ein Service in Docker](docker.md) · Nächste Anleitung: [Datenschutz: Fristen, Auskunft, Löschen](privacy.md)

[Alle Anleitungen](README.md)
