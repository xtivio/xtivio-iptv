package com.xtivio.iptv

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSpec

/**
 * Feeds an ExoPlayer tile from a [ConnectionBroker.Feed] instead of its own network connection.
 * The address in the DataSpec is ignored: the broker already owns the connection. Closing the data source
 * does not close the feed (the player may reopen it after an error and carries on from the unread data).
 * UNCOMPILED here: device build and test needed.
 */
@UnstableApi
class BrokerDataSource(private val feed: ConnectionBroker.Feed) : BaseDataSource(/* isNetwork= */ false) {
    private var uri: Uri? = null
    private var opened = false

    override fun open(dataSpec: DataSpec): Long {
        uri = dataSpec.uri
        transferInitializing(dataSpec)
        opened = true
        transferStarted(dataSpec)
        return C.LENGTH_UNSET.toLong()
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        val n = feed.read(buffer, offset, length, 30000)
        if (n < 0) return C.RESULT_END_OF_INPUT
        bytesTransferred(n)
        return n
    }

    override fun getUri(): Uri? = uri

    override fun close() {
        uri = null
        if (opened) { opened = false; transferEnded() }
    }
}
