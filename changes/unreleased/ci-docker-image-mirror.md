---
section: Internal
---

CI and release jobs pull their Node container images from the Docker Hub mirror on Google Container Registry, with the same pinned digest, because hosted runners failed anonymous Docker Hub pulls.
