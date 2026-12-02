#!/bin/bash

DIRS="$1"
if [ -d "$1/browser" ]; then
    DIRS="$1 $1/browser"
fi
for DIR in $DIRS; do
    if [ -d "$DIR" ]; then
        for i in live pie-chart logs compilers config; do
            rm -f "$DIR/$i"
        done
        rm -f "$DIR/htaccess" "$DIR/favicon.png"
    fi
done
