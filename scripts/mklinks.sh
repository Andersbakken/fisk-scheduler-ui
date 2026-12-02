#!/bin/bash

# Angular 18 builds into $1/browser, the directory web servers serve. The
# extras go there and, for setups that still point at $1 (or alias files like
# favicon.png from it), into $1 as well.
DIRS="$1"
if [ -d "$1/browser" ]; then
    DIRS="$1 $1/browser"
fi
for DIR in $DIRS; do
    mkdir -p "$DIR"
    cp img/favicon.png "$DIR"/
    cp package.json "$DIR"/
    # Client side routes; let the web server answer them with index.html.
    for i in live pie-chart logs compilers config; do
        ln -sf ./index.html "$DIR/$i"
    done
    echo 'FileETag None
<ifModule mod_headers.c>
Header unset ETag
Header set Cache-Control "max-age=0, no-cache, no-store, must-revalidate"
Header set Pragma "no-cache"
Header set Expires "Wed, 11 Jan 1984 05:00:00 GMT"
</ifModule>' > "$DIR/htaccess"
done
