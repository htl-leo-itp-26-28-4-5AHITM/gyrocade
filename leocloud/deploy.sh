#!/usr/bin/env bash
# Baut Gyrocade, pusht das Image nach ghcr.io und deployt es auf LeoCloud.
# Aufruf im Repo-Root:  ./leocloud/deploy.sh <github-user>
set -euo pipefail
cd "$(dirname "$0")/.."

GH_USER="$(printf '%s' "${1:?Aufruf: ./leocloud/deploy.sh <github-user>}" | tr '[:upper:]' '[:lower:]')"
APP=gyrocade
IMAGE="ghcr.io/$GH_USER/$APP"

step() { printf '\n==> %s\n' "$*"; }
fail() { printf '\n!! %s\n' "$*" >&2; exit 1; }
check_context() {
  [ "$(kubectl config current-context 2>/dev/null)" = leocloud ] \
    || fail "kubectl-Kontext ist nicht 'leocloud'. Zuerst ausführen: leocloud auth login"
}

step "1/4 Tools"
kubectl version --client >/dev/null 2>&1 || fail "kubectl fehlt: https://kubernetes.io/docs/tasks/tools/#kubectl"
leocloud --version >/dev/null 2>&1 \
  || fail 'leocloud fehlt. Installieren: bash -c "$(curl -fsSL https://cloud.htl-leonding.ac.at/html/install.sh)"'

step "2/4 Docker"
docker version --format '{{.Server.Version}}' >/dev/null 2>&1 \
  || fail "Docker läuft nicht (bei Colima: colima start)."
docker buildx version >/dev/null 2>&1 || fail "Das Docker-Plugin buildx fehlt. Installieren:
   brew install docker-buildx
   mkdir -p ~/.docker/cli-plugins
   ln -sfn \"\$(brew --prefix)/opt/docker-buildx/bin/docker-buildx\" ~/.docker/cli-plugins/docker-buildx"

step "3/4 Login ghcr.io"
docker login ghcr.io </dev/null 2>&1 | grep -q 'Login Succeeded' || fail "Kein gültiger ghcr.io-Login.
   1. Classic Token mit write:packages anlegen (Ablauf: Ende Schuljahr):
      https://github.com/settings/tokens/new?scopes=write:packages&description=LeoCloud
   2. docker login ghcr.io -u $GH_USER   (bei Password: den Token einfügen)
   Danach das Skript erneut starten."

step "4/4 Login LeoCloud"
check_context
kubectl get pods >/dev/null || fail "kubectl get pods abgelehnt. Zuerst ausführen: leocloud auth login"

NS="$(kubectl config view --minify -o jsonpath='{..namespace}')"
HOST="$(leocloud get template nginx | awk '/- host:/ {gsub(/"/, "", $3); print $3; exit}')"
[ -n "$HOST" ] || fail "Hostname nicht gefunden (leocloud get template nginx)."
echo "Namespace: $NS"
echo "Hostname:  $HOST"
echo "Image:     $IMAGE"

read -rp $'\nImage bauen, pushen und auf LeoCloud deployen? [j/N] ' ok
[[ "$ok" =~ ^[jJyY]$ ]] || fail "Abgebrochen."

step "Build + Push (linux/amd64)"
TAG="$(date -u +%Y%m%d-%H%M%S)"
docker buildx build --platform linux/amd64 -t "$IMAGE:$TAG" --push .

step "Ist das Package öffentlich?"
if ! DOCKER_CONFIG="$(mktemp -d)" docker manifest inspect "$IMAGE:$TAG" >/dev/null 2>&1; then
  fail "Das Package ist privat – der Cluster kann das Image nicht laden.
   ACHTUNG: Ein öffentliches Package kann nicht wieder privat werden. Code und alle Dateien
   im Image sind dann für jeden lesbar (Secrets/Zertifikate hält .dockerignore draußen).
   Öffentlich machen: https://github.com/users/$GH_USER/packages/container/$APP/settings
   → ganz unten 'Danger Zone' → Change visibility → Public → Namen eintippen → bestätigen.
   Danach das Skript erneut starten."
fi
echo "ja"

step "Apply"
check_context
sed -e "s|__IMAGE__|$IMAGE:$TAG|" -e "s|__HOST__|$HOST|g" leocloud/gyrocade.yaml | kubectl apply -f -

step "Prüfen"
kubectl rollout status "deployment/$APP" --timeout=180s \
  || { kubectl get pods -l "app=$APP"; kubectl get events --sort-by=.lastTimestamp | tail -15; fail "Rollout fehlgeschlagen."; }
kubectl get pods -l "app=$APP"

code=000
for _ in $(seq 1 12); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "https://$HOST/" || true)"
  [ "$code" = 200 ] && break
  sleep 5
done
[ "$code" = 200 ] || fail "https://$HOST/ antwortet mit $code statt 200."

digest="$(docker buildx imagetools inspect "$IMAGE:$TAG" --format '{{.Manifest.Digest}}')"
for id in $(kubectl get pods -l "app=$APP" -o jsonpath='{range .items[*]}{.status.containerStatuses[0].imageID}{"\n"}{end}'); do
  [[ "$id" == *"@$digest" ]] || fail "Ein Pod läuft mit einem alten Image: $id (erwartet @$digest)"
done

printf '\nFertig: https://%s  (Controller: https://%s/play, Image-Tag %s)\n' "$HOST" "$HOST" "$TAG"
