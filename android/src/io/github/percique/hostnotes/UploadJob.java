package io.github.percique.hostnotes;

import android.app.job.JobParameters;
import android.app.job.JobService;

public class UploadJob extends JobService {
    @Override public boolean onStartJob(JobParameters params) {
        new Thread(() -> {
            boolean retry = Queue.flush(getApplicationContext());
            jobFinished(params, retry);
        }, "hostnotes-upload").start();
        return true;
    }

    @Override public boolean onStopJob(JobParameters params) {
        return Queue.hasPendingForCurrentServer(getApplicationContext());
    }
}
