# The image behind `convert_file`: the standard Agentry sandbox image plus LibreOffice without a GUI.
#   docker build -t agentry/run-office:1 images/run-office
FROM ghcr.io/fakhrulfaiz/agentry-sandbox:1
USER root
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui fonts-liberation fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*
