# The image render-docs.py runs a package's help pages and CITATION in: R, the LaTeX packages that R's manuals use, what
# R reads NEWS.md with (commonmark, xml2), and the packages whose help page macros others use (RdMacros in DESCRIPTION).
# R, LaTeX and the R packages are dated snapshots, so building it again gives the same.
#
#   docker build -t bioc-render-docs -f scripts/render-docs.Dockerfile scripts
FROM rocker/r-ver:4.6.2@sha256:110cf95959f349835d9885b80772332a2bae4512c19afce99828d4a194ebe84c
ENV TLNET=https://texlive.info/tlnet-archive/2026/12/22/tlnet PATH=$PATH:/usr/local/texlive/bin/linux
RUN apt-get update && apt-get install -y --no-install-recommends libxml2-16 && rm -rf /var/lib/apt/lists/* \
 && /rocker_scripts/install_texlive.sh $TLNET \
 && tlmgr install --repository $TLNET amsfonts jknapltx rsfs psnfss times helvetic courier cm-super lm bera upquote dvips \
 && install2.r --error --repos https://p3m.dev/cran/__linux__/resolute/2026-12-22 commonmark xml2 Rdpack mathjaxr lifecycle
