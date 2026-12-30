package io.github.percique.hostnotes;

import android.app.PendingIntent;
import android.content.Intent;
import android.os.Build;
import android.service.quicksettings.Tile;
import android.service.quicksettings.TileService;

/** Quick Settings tile: opens Quick note (or Connect if no server is configured yet). */
public class NoteTile extends TileService {
    @Override public void onStartListening() {
        Tile t = getQsTile();
        if (t == null) return;
        t.setState(Tile.STATE_INACTIVE);
        t.setLabel(getString(R.string.tile_label));
        t.updateTile();
    }

    @Override public void onClick() {
        if (isLocked()) unlockAndRun(this::launch);
        else launch();
    }

    private void launch() {
        Intent i = Config.hasServer(this)
                ? new Intent(this, Capture.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                : new Intent(this, Connect.class)
                        .putExtra(Connect.EXTRA_OPEN_CAPTURE, true)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (Build.VERSION.SDK_INT >= 34) {
            PendingIntent pi = PendingIntent.getActivity(this, 50, i,
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            startActivityAndCollapse(pi);
        } else {
            launchLegacy(i);
        }
    }

    @SuppressWarnings("deprecation")
    private void launchLegacy(Intent i) {
        startActivityAndCollapse(i);
    }
}
