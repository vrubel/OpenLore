#!/bin/sh
# Linux containers can run the test suite as root. Keep chmod(000) effective
# for the test process and its children, even with inherited capabilities.
set -eu
if [ "$(id -u)" = 0 ]; then
  drop=-dac_override,-dac_read_search
  exec setpriv --bounding-set="$drop" --inh-caps="$drop" --no-new-privs "$@"
fi
exec "$@"
