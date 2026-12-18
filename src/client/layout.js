const idle = (callback, timeout = 2000) => {
      if ('requestIdleCallback' in window) {
        window.requestIdleCallback(callback, { timeout });
      } else {
        window.setTimeout(callback, timeout);
      }
    };
    const afterLoadAndIdle = (callback, timeout) => {
      const schedule = () => idle(callback, timeout);
      if (document.readyState === 'complete') schedule();
      else window.addEventListener('load', schedule, { once: true });
    };
    const loadModule = (src) => new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.type = 'module';
      script.src = src;
      script.onload = resolve;
      script.onerror = () => reject(new Error('Could not load module: ' + src));
      document.head.append(script);
    });

    // Show the signed-in header right away when this device has seen a sign-in;
    // the auth module confirms or reverts it once the session restores.
    const authCriticalPath = window.location.pathname === '/auth' || window.location.pathname.startsWith('/account');
    let hasSessionHint = authCriticalPath;
    try {
      const knownAccounts = JSON.parse(localStorage.getItem('cc:known-accounts') || '[]');
      hasSessionHint = hasSessionHint || (Array.isArray(knownAccounts) && knownAccounts.length > 0)
        || Boolean(localStorage.getItem('cc:pds-session'));
      if (hasSessionHint) {
        document.querySelectorAll('[data-login-link]').forEach((link) => { link.hidden = true; });
        const headerAccount = document.querySelector('[data-account-link]');
        if (headerAccount) headerAccount.hidden = false;
        const mobileAccountLink = document.querySelector('[data-mobile-account-link]');
        if (mobileAccountLink) mobileAccountLink.hidden = false;
        document.querySelectorAll('[data-feed-client-picker], [data-notifications-link]').forEach((link) => { link.hidden = false; });
        const cachedAvatar = Array.isArray(knownAccounts) && knownAccounts[0] && knownAccounts[0].avatar;
        const avatarImage = document.querySelector('[data-account-avatar]');
        const avatarPlaceholder = document.querySelector('[data-account-placeholder]');
        if (avatarImage && cachedAvatar) {
          avatarImage.src = cachedAvatar;
          avatarImage.hidden = false;
          if (avatarPlaceholder) avatarPlaceholder.hidden = true;
        }
      }
    } catch (error) {}

    const loadAuthModule = () => loadModule('/components/atproto-auth.js?v=__ATPROTO_AUTH_HASH__').catch((error) => {
      console.error(error);
      window.dispatchEvent(new Event('coffee-and-code-auth-ready'));
    });
    // The auth bundle is large and most page views never use it immediately.
    // Account/authentication flows need it now; ordinary pages load it in idle
    // time instead of letting it compete with rendering and images.
    if (authCriticalPath) loadAuthModule();
    else idle(loadAuthModule, hasSessionHint ? 500 : 1500);

    const loadAnalytics = () => afterLoadAndIdle(() => {
      const analytics = document.createElement('script');
      analytics.src = 'https://cloud.umami.is/script.js';
      analytics.async = true;
      analytics.dataset.websiteId = 'ce9dca73-97c8-4831-8951-90b7fe8525b6';
      document.head.append(analytics);
    }, 2500);
    // Defer analytics on prerendered pages so a hover never logs a pageview.
    if (document.prerendering) {
      document.addEventListener('prerenderingchange', loadAnalytics, { once: true });
    } else {
      loadAnalytics();
    }

    // Search bar drop-downs apply as soon as they change.
    document.querySelectorAll('form.search-bar [data-search-auto-submit]').forEach((control) => {
      control.addEventListener('change', () => {
        const form = control.form;
        if (form) form.requestSubmit ? form.requestSubmit() : form.submit();
      });
    });
  

    // Load view counts without blocking the page.
    const viewCounterEndpoint = 'https://reads.coffeencode.cc/';
    const viewCounters = [...document.querySelectorAll('[data-view-counter][data-path]')];
    const renderViewCount = (element, views) => {
      element.textContent = Number(views).toLocaleString();
    };
    const loadViewCounters = (elements) => {
      if (!elements.length) return;
      const paths = elements.map((element) => element.dataset.path);
      const query = paths.length === 1
        ? 'path=' + encodeURIComponent(paths[0])
        : 'paths=' + encodeURIComponent(JSON.stringify(paths));
      const updateDb = elements[0].dataset.updateDb === 'true';
      fetch(viewCounterEndpoint + '?' + query + '&update-db=' + updateDb)
        .then((response) => response.ok ? response.json() : Promise.reject(new Error('View counter request failed')))
        .then((result) => {
          if (!result.success) return;
          result.data.forEach((item) => {
            elements.filter((element) => element.dataset.path === item.path).forEach((element) => renderViewCount(element, item.views));
          });
        })
        .catch(() => {
          // Keep the server-rendered dash as a quiet baseline when the
          // optional counter service is unavailable, rather than leaving a
          // misleading blank value in the engagement metadata.
          elements.forEach((element) => {
            element.textContent = '—';
            element.setAttribute('aria-label', 'View count unavailable');
            element.title = 'View count unavailable';
          });
        });
    };
    // Update stamps store UTC ISO strings in the record — translate them into
    // the visitor's timezone. Server HTML keeps an en-US fallback for no-JS.
    const relativeUpdateAge = (ms) => {
      const minutes = Math.round(ms / 60000);
      if (minutes < 1) return 'just now';
      if (minutes < 60) return minutes + ' min ago';
      const hours = Math.round(minutes / 60);
      if (hours < 24) return hours + ' hr ago';
      const days = Math.round(hours / 24);
      if (days === 1) return 'yesterday';
      if (days < 7) return days + ' days ago';
      const weeks = Math.round(days / 7);
      if (weeks < 5) return weeks + ' wk ago';
      const months = Math.round(days / 30.44);
      if (months < 12) return months + ' mo ago';
      return Math.round(days / 365.25) + ' yr ago';
    };
    const localizeTimeStamps = () => {
      const now = new Date();
      document.querySelectorAll('time[data-local-updated]').forEach((el) => {
        const stamp = Date.parse(el.getAttribute('datetime') || '');
        if (!Number.isFinite(stamp)) return;
        const date = new Date(stamp);
        const sameDay = date.toDateString() === now.toDateString();
        const primary = sameDay
          ? date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
          : (now - date) < 6 * 86400000
            ? date.toLocaleDateString(undefined, { weekday: 'long' })
            : date.toLocaleDateString(undefined, {
              month: 'short',
              day: 'numeric',
              ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
            });
        el.textContent = 'Last updated ' + primary + ' · ' + relativeUpdateAge(now - date);
        el.title = date.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' });
      });
      document.querySelectorAll('time[data-local-time]').forEach((el) => {
        const stamp = Date.parse(el.getAttribute('datetime') || '');
        if (!Number.isFinite(stamp)) return;
        el.textContent = new Date(stamp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
      });
    };
    localizeTimeStamps();
    // Keep "x min ago" honest on pages left open.
    if (document.querySelector('time[data-local-updated]')) setInterval(localizeTimeStamps, 60000);

    const startViewCounters = () => {
      loadViewCounters(viewCounters.slice(0, 10));
      const lazyViewCounters = viewCounters.slice(10);
      if (lazyViewCounters.length && 'IntersectionObserver' in window) {
        const viewCounterObserver = new IntersectionObserver((entries) => {
          entries.filter((entry) => entry.isIntersecting).forEach((entry) => {
            viewCounterObserver.unobserve(entry.target);
            loadViewCounters([entry.target]);
          });
        }, { threshold: 0.1 });
        lazyViewCounters.forEach((element) => viewCounterObserver.observe(element));
      } else {
      loadViewCounters(lazyViewCounters);
      }
    };
    // Pages are prerendered on link hover (speculation rules); defer the
    // counted fetch until the prerendered page is actually activated so a
    // hover alone never records a view.
    if (document.prerendering) {
      document.addEventListener('prerenderingchange', startViewCounters, { once: true });
    } else {
      startViewCounters();
    }

    // In-article videos use one of two branded players. 'autoplay' is ambient:
    // loops muted, click toggles pause, one floating mute button. 'controls'
    // adds the full bar — timeline with sprite hover previews, volume,
    // fullscreen. Both autoplay muted in view; a manual pause sticks.
    document.querySelectorAll('video[data-autoplay-view]').forEach(function(video) {
      var controlsMode = video.getAttribute('data-playback') === 'controls';
      var wrap = document.createElement('div');
      wrap.className = 'cc-player cc-player--paused';
      if (video.parentNode) {
        video.parentNode.insertBefore(wrap, video);
        wrap.appendChild(video);
      } else {
        return;
      }

      function fmtTime(seconds) {
        if (!isFinite(seconds) || seconds < 0) return '0:00';
        var total = Math.floor(seconds);
        var mins = Math.floor(total / 60);
        var secs = ('0' + (total % 60)).slice(-2);
        if (mins >= 60) return Math.floor(mins / 60) + ':' + ('0' + (mins % 60)).slice(-2) + ':' + secs;
        return mins + ':' + secs;
      }

      function setPausedClass() {
        wrap.classList.toggle('cc-player--paused', video.paused);
      }

      var userPaused = false;
      function togglePlay() {
        if (video.paused) {
          userPaused = false;
          video.play().catch(function() {});
        } else {
          userPaused = true;
          video.pause();
        }
      }

      // Center play/pause affordance — always visible while paused.
      var bigPlay = document.createElement('button');
      bigPlay.type = 'button';
      bigPlay.className = 'cc-player__bigplay';
      bigPlay.setAttribute('aria-label', 'Play video');
      bigPlay.innerHTML = '<i class="fa-solid fa-play" aria-hidden="true"></i>';
      bigPlay.addEventListener('click', function(event) {
        event.stopPropagation();
        togglePlay();
      });
      wrap.appendChild(bigPlay);
      video.addEventListener('click', togglePlay);
      video.addEventListener('play', function() {
        setPausedClass();
        bigPlay.setAttribute('aria-label', 'Pause video');
      });
      video.addEventListener('pause', function() {
        setPausedClass();
        bigPlay.setAttribute('aria-label', 'Play video');
      });

      function toggleMute() {
        video.muted = !video.muted;
        if (!video.muted && video.volume === 0) video.volume = 0.5;
      }

      function createDownloadButton(className) {
        var download = document.createElement('a');
        download.className = className;
        download.href = video.currentSrc || video.src;
        var filename = 'video';
        try {
          filename = decodeURIComponent(new URL(download.href, window.location.href).pathname.split('/').pop()) || filename;
        } catch (error) { /* use a generic filename */ }
        download.setAttribute('download', filename);
        download.setAttribute('aria-label', 'Download video');
        download.title = 'Download video';
        download.innerHTML = '<i class="fa-solid fa-download" aria-hidden="true"></i>';
        download.addEventListener('click', function(event) {
          event.stopPropagation();
        });
        return download;
      }

      function hasAudioTrack() {
        if (video.audioTracks && typeof video.audioTracks.length === 'number') {
          return video.audioTracks.length > 0;
        }
        if (typeof video.mozHasAudio === 'boolean') return video.mozHasAudio;
        if (typeof video.webkitAudioDecodedByteCount === 'number' && video.webkitAudioDecodedByteCount > 0) return true;
        return null;
      }

      if (!controlsMode) {
        // Ambient player: floating audio and download controls.
        var miniActions = document.createElement('div');
        miniActions.className = 'cc-player__mini-actions';
        var muteMini = document.createElement('button');
        muteMini.type = 'button';
        muteMini.className = 'cc-player__mute-mini';
        muteMini.setAttribute('aria-label', 'Unmute video');
        muteMini.innerHTML = '<i class="fa-solid fa-volume-xmark" aria-hidden="true"></i>';
        muteMini.addEventListener('click', function(event) {
          event.stopPropagation();
          toggleMute();
        });
        video.addEventListener('volumechange', function() {
          var mutedNow = video.muted || video.volume === 0;
          muteMini.innerHTML = '<i class="fa-solid fa-volume-' + (mutedNow ? 'xmark' : 'high') + '" aria-hidden="true"></i>';
          muteMini.setAttribute('aria-label', mutedNow ? 'Unmute video' : 'Mute video');
        });
        miniActions.appendChild(createDownloadButton('cc-player__mute-mini cc-player__download-mini'));
        miniActions.appendChild(muteMini);
        wrap.appendChild(miniActions);

        function updateMiniAudioControl() {
          var audio = hasAudioTrack();
          if (audio === false) muteMini.hidden = true;
          else if (audio === true) muteMini.hidden = false;
        }
        video.addEventListener('loadedmetadata', updateMiniAudioControl);
        video.addEventListener('loadeddata', updateMiniAudioControl);
        video.addEventListener('playing', updateMiniAudioControl);
        updateMiniAudioControl();
      } else {
        // Full-controls player. Native controls stay as the no-JS fallback in
        // the markup; once this enhancement runs they come off.
        video.removeAttribute('controls');

        var bar = document.createElement('div');
        bar.className = 'cc-player__bar';

        // Timeline with buffered/progress fills and a hover thumbnail tooltip.
        var timeline = document.createElement('div');
        timeline.className = 'cc-player__timeline';
        timeline.setAttribute('role', 'slider');
        timeline.setAttribute('aria-label', 'Seek');
        timeline.tabIndex = 0;
        var track = document.createElement('div');
        track.className = 'cc-player__track';
        var buffered = document.createElement('div');
        buffered.className = 'cc-player__buffered';
        var progress = document.createElement('div');
        progress.className = 'cc-player__progress';
        track.appendChild(buffered);
        track.appendChild(progress);
        timeline.appendChild(track);
        var tip = document.createElement('div');
        tip.className = 'cc-player__tip';
        var tipThumb = document.createElement('span');
        tipThumb.className = 'cc-player__tip-thumb';
        var tipTime = document.createElement('span');
        tipTime.className = 'cc-player__time cc-player__time--tip';
        tip.appendChild(tipThumb);
        tip.appendChild(tipTime);
        timeline.appendChild(tip);
        bar.appendChild(timeline);

        var storyboard = null;
        try {
          var parsed = JSON.parse(video.getAttribute('data-storyboard') || 'null');
          if (parsed && parsed.sprite && parsed.interval && parsed.width && parsed.height && parsed.cols && parsed.rows && parsed.frames) {
            storyboard = parsed;
            // New sprites are captured at 2× and carry a CSS display size;
            // older ones omit those fields and continue to display 1:1.
            var scale = 1;
            if (parsed.displayWidth && parsed.displayWidth <= parsed.width) scale = parsed.displayWidth / parsed.width;
            else if (parsed.displayHeight && parsed.displayHeight <= parsed.height) scale = parsed.displayHeight / parsed.height;
            storyboard.displayWidth = Math.max(1, Math.round(parsed.width * scale));
            storyboard.displayHeight = Math.max(1, Math.round(parsed.height * scale));
            tipThumb.style.width = storyboard.displayWidth + 'px';
            tipThumb.style.height = storyboard.displayHeight + 'px';
            tipThumb.style.backgroundImage = 'url("' + parsed.sprite + '")';
            tipThumb.style.backgroundSize = Math.round(parsed.width * parsed.cols * scale) + 'px ' + Math.round(parsed.height * parsed.rows * scale) + 'px';
          }
        } catch (error) { /* malformed storyboard data — plain tooltip */ }
        if (!storyboard) tipThumb.remove();

        function seekFraction(event) {
          var rect = track.getBoundingClientRect();
          var x = (event.clientX - rect.left) / rect.width;
          return Math.min(1, Math.max(0, x));
        }

        var scrubbing = false;
        function scrubTo(event) {
          if (!isFinite(video.duration)) return;
          video.currentTime = seekFraction(event) * video.duration;
        }
        timeline.addEventListener('pointerdown', function(event) {
          scrubbing = true;
          timeline.classList.add('cc-player__timeline--scrubbing');
          timeline.setPointerCapture(event.pointerId);
          scrubTo(event);
        });
        timeline.addEventListener('pointermove', function(event) {
          if (scrubbing) scrubTo(event);
          if (!isFinite(video.duration) || !video.duration) return;
          var fraction = seekFraction(event);
          var hoverTime = fraction * video.duration;
          tip.style.display = 'block';
          var timelineWidth = timeline.clientWidth;
          var tipX = fraction * timelineWidth;
          var tipHalf = tip.offsetWidth / 2;
          tipX = Math.min(Math.max(tipX, tipHalf), timelineWidth - tipHalf);
          tip.style.left = tipX + 'px';
          tipTime.textContent = fmtTime(hoverTime);
          if (storyboard) {
            // Storyboard intervals are integer milliseconds (ATProto has no float type).
            var index = Math.min(storyboard.frames - 1, Math.floor((hoverTime * 1000) / storyboard.interval));
            var col = index % storyboard.cols;
            var row = Math.floor(index / storyboard.cols);
            tipThumb.style.backgroundPosition = '-' + (col * storyboard.displayWidth) + 'px -' + (row * storyboard.displayHeight) + 'px';
          }
        });
        timeline.addEventListener('pointerup', function() {
          scrubbing = false;
          timeline.classList.remove('cc-player__timeline--scrubbing');
        });
        timeline.addEventListener('pointercancel', function() {
          scrubbing = false;
          timeline.classList.remove('cc-player__timeline--scrubbing');
        });
        timeline.addEventListener('mouseleave', function() {
          tip.style.display = 'none';
        });
        timeline.addEventListener('keydown', function(event) {
          if (!isFinite(video.duration)) return;
          if (event.key === 'ArrowLeft') { video.currentTime = Math.max(0, video.currentTime - 5); event.preventDefault(); }
          if (event.key === 'ArrowRight') { video.currentTime = Math.min(video.duration, video.currentTime + 5); event.preventDefault(); }
        });

        // Control row: play/pause, time, spacer, mute, volume, fullscreen.
        var controls = document.createElement('div');
        controls.className = 'cc-player__controls';

        var playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'cc-player__btn';
        playBtn.setAttribute('aria-label', 'Play');
        playBtn.innerHTML = '<i class="fa-solid fa-play" aria-hidden="true"></i>';
        playBtn.addEventListener('click', function(event) {
          event.stopPropagation();
          togglePlay();
        });
        controls.appendChild(playBtn);
        video.addEventListener('play', function() {
          playBtn.innerHTML = '<i class="fa-solid fa-pause" aria-hidden="true"></i>';
          playBtn.setAttribute('aria-label', 'Pause');
        });
        video.addEventListener('pause', function() {
          playBtn.innerHTML = '<i class="fa-solid fa-play" aria-hidden="true"></i>';
          playBtn.setAttribute('aria-label', 'Play');
        });

        var timeLabel = document.createElement('span');
        timeLabel.className = 'cc-player__time';
        timeLabel.textContent = '0:00 / 0:00';
        controls.appendChild(timeLabel);
        function updateTime() {
          timeLabel.textContent = fmtTime(video.currentTime) + ' / ' + fmtTime(video.duration);
        }
        video.addEventListener('timeupdate', updateTime);
        video.addEventListener('loadedmetadata', updateTime);
        video.addEventListener('durationchange', updateTime);

        video.addEventListener('timeupdate', function() {
          if (isFinite(video.duration) && video.duration) {
            progress.style.width = (video.currentTime / video.duration * 100) + '%';
          }
        });
        video.addEventListener('progress', function() {
          if (isFinite(video.duration) && video.duration && video.buffered.length) {
            buffered.style.width = (video.buffered.end(video.buffered.length - 1) / video.duration * 100) + '%';
          }
        });

        var spacer = document.createElement('span');
        spacer.className = 'cc-player__spacer';
        controls.appendChild(spacer);

        var muteBtn = document.createElement('button');
        muteBtn.type = 'button';
        muteBtn.className = 'cc-player__btn';
        muteBtn.setAttribute('aria-label', 'Unmute');
        muteBtn.innerHTML = '<i class="fa-solid fa-volume-xmark" aria-hidden="true"></i>';
        muteBtn.addEventListener('click', function(event) {
          event.stopPropagation();
          toggleMute();
        });
        controls.appendChild(createDownloadButton('cc-player__btn cc-player__download'));
        controls.appendChild(muteBtn);

        var volume = document.createElement('input');
        volume.type = 'range';
        volume.className = 'cc-player__volume';
        volume.min = '0';
        volume.max = '1';
        volume.step = '0.05';
        volume.value = '1';
        volume.setAttribute('aria-label', 'Volume');
        volume.addEventListener('input', function() {
          video.volume = Number(volume.value);
          video.muted = Number(volume.value) === 0;
        });
        controls.appendChild(volume);
        video.addEventListener('volumechange', function() {
          var mutedNow = video.muted || video.volume === 0;
          muteBtn.innerHTML = '<i class="fa-solid fa-volume-' + (mutedNow ? 'xmark' : video.volume < 0.5 ? 'low' : 'high') + '" aria-hidden="true"></i>';
          muteBtn.setAttribute('aria-label', mutedNow ? 'Unmute' : 'Mute');
          if (!video.muted) volume.value = String(video.volume);
        });

        if (document.fullscreenEnabled) {
          var fullBtn = document.createElement('button');
          fullBtn.type = 'button';
          fullBtn.className = 'cc-player__btn';
          fullBtn.setAttribute('aria-label', 'Fullscreen');
          fullBtn.innerHTML = '<i class="fa-solid fa-expand" aria-hidden="true"></i>';
          fullBtn.addEventListener('click', function(event) {
            event.stopPropagation();
            if (document.fullscreenElement) document.exitFullscreen().catch(function() {});
            else if (wrap.requestFullscreen) wrap.requestFullscreen().catch(function() {});
          });
          document.addEventListener('fullscreenchange', function() {
            var inFull = document.fullscreenElement === wrap;
            fullBtn.innerHTML = '<i class="fa-solid fa-' + (inFull ? 'compress' : 'expand') + '" aria-hidden="true"></i>';
            fullBtn.setAttribute('aria-label', inFull ? 'Exit fullscreen' : 'Fullscreen');
          });
          controls.appendChild(fullBtn);
        }

        // While hovered, CSS keeps the bar visible. Once the pointer leaves,
        // keep it for exactly two more seconds; touch/keyboard interactions get
        // the same short grace period.
        var hideTimer = 0;
        function showBar() {
          bar.classList.add('cc-player__bar--pinned');
          clearTimeout(hideTimer);
        }
        function hideBarSoon() {
          clearTimeout(hideTimer);
          hideTimer = setTimeout(function() {
            bar.classList.remove('cc-player__bar--pinned');
          }, 2000);
        }
        wrap.addEventListener('mouseenter', showBar);
        wrap.addEventListener('mousemove', showBar);
        wrap.addEventListener('mouseleave', hideBarSoon);
        wrap.addEventListener('touchstart', function() {
          showBar();
          hideBarSoon();
        }, { passive: true });
        video.addEventListener('pause', function() {
          showBar();
          if (!wrap.matches(':hover')) hideBarSoon();
        });
        showBar();
        hideBarSoon();

        bar.appendChild(controls);
        wrap.appendChild(bar);
      }

      // Muted autoplay in view, pause off screen — allowed without a user
      // gesture. Once the reader pauses manually the video stays paused.
      if (!('IntersectionObserver' in window)) {
        video.play().catch(function() {});
        return;
      }
      var observer = new IntersectionObserver(function(entries) {
        entries.forEach(function(entry) {
          if (entry.isIntersecting) {
            if (!userPaused) video.play().catch(function() {});
          } else {
            video.pause();
          }
        });
      }, { threshold: 0.25 });
      observer.observe(video);
    });

    // Public totals are non-critical and listing pages can contain dozens of
    // stories. Defer them briefly, then batch all subjects into one request
    // instead of firing a separate worker/API round trip for every card.
    const COUNTS_CACHE_KEY = 'cc.counts';
    const COUNTS_CACHE_MAX = 400;
    const loadCountsCache = () => {
      try {
        const parsed = JSON.parse(localStorage.getItem(COUNTS_CACHE_KEY) || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    };
    const saveCountsCache = (cache) => {
      try {
        const entries = Object.entries(cache);
        if (entries.length > COUNTS_CACHE_MAX) {
          entries.sort((a, b) => (b[1]?.t || 0) - (a[1]?.t || 0)).length = COUNTS_CACHE_MAX;
        }
        localStorage.setItem(COUNTS_CACHE_KEY, JSON.stringify(Object.fromEntries(entries)));
      } catch { /* Full or blocked storage just skips the cache. */ }
    };
    const applyReactionCounts = (container, counts) => {
      const likeCount = container.querySelector('[data-reaction-count="like"]');
      if (likeCount) likeCount.textContent = Number(counts.likes || 0).toLocaleString();
      const saveCount = container.querySelector('[data-save-count]');
      if (saveCount) saveCount.textContent = Number(counts.saves || 0).toLocaleString();
      const viewCount = container.querySelector('[data-at-view-count]');
      if (viewCount) viewCount.textContent = Number(counts.views || 0).toLocaleString();
      const commentCount = container.querySelector('[data-at-comment-count]');
      if (commentCount) commentCount.textContent = Number(counts.comments || 0).toLocaleString();
      const repostCount = container.querySelector('[data-repost-count]');
      if (repostCount) repostCount.textContent = Number(counts.reposts || 0).toLocaleString();
    };
    const viewCountElements = [...document.querySelectorAll('[data-at-uri]')];
    const reactionContainers = [...document.querySelectorAll('[data-reaction-subject]')];
    const reactionSubjects = [...new Set([
      ...viewCountElements.map((element) => element.dataset.atUri),
      ...reactionContainers.map((container) => container.dataset.reactionSubject),
    ].filter(Boolean))];
    // Show the last-seen counts instantly, then refresh them in the
    // background — revisits render real numbers instead of dashes.
    const countsCache = loadCountsCache();
    viewCountElements.forEach((element) => {
      const cached = countsCache[element.dataset.atUri]?.v;
      if (cached) element.textContent = Number(cached.views || 0).toLocaleString();
    });
    reactionContainers.forEach((container) => {
      const cached = countsCache[container.dataset.reactionSubject]?.v;
      if (cached) applyReactionCounts(container, cached);
    });
    const markReactionCountsUnavailable = (container) => {
      container.querySelectorAll('[data-reaction-count]').forEach((count) => { count.textContent = '—'; });
      const viewCount = container.querySelector('[data-at-view-count]');
      if (viewCount) viewCount.textContent = '—';
      const commentCount = container.querySelector('[data-at-comment-count]');
      if (commentCount) commentCount.textContent = '—';
      const repostCount = container.querySelector('[data-repost-count]');
      if (repostCount) repostCount.textContent = '—';
      const saveCount = container.querySelector('[data-save-count]');
      if (saveCount) saveCount.textContent = '—';
      const status = container.querySelector('.article-reactions__status');
      if (status && !status.textContent) status.textContent = 'Interaction counts are temporarily unavailable.';
    };
    if (reactionSubjects.length) {
      idle(() => {
        const chunks = [];
        for (let index = 0; index < reactionSubjects.length; index += 50) {
          chunks.push(reactionSubjects.slice(index, index + 50));
        }
        Promise.all(chunks.map((subjects) => fetch('/api/reactions/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ subjects }),
        }).then((response) => response.ok ? response.json() : Promise.reject(new Error('Reaction count request failed')))))
          .then((payloads) => {
            const results = Object.assign({}, ...payloads.map((payload) => payload.results || {}));
            const fresh = loadCountsCache();
            viewCountElements.forEach((element) => {
              const counts = results[element.dataset.atUri];
              element.textContent = counts ? Number(counts.views || 0).toLocaleString() : '—';
            });
            reactionContainers.forEach((container) => {
              const counts = results[container.dataset.reactionSubject];
              if (!counts) {
                markReactionCountsUnavailable(container);
                return;
              }
              applyReactionCounts(container, counts);
              fresh[container.dataset.reactionSubject] = { v: counts, t: Date.now() };
              // The repost button reposts the publication's earliest linking
              // Bluesky post; it stays hidden when no such post exists.
              const repostButton = container.querySelector('[data-repost]');
              if (repostButton && counts.repostTarget && counts.repostTarget.uri) {
                container.dataset.bskyRepostUri = counts.repostTarget.uri;
                container.dataset.bskyRepostCid = counts.repostTarget.cid || '';
                repostButton.hidden = false;
              }
              if (counts.partial) {
                const status = container.querySelector('.article-reactions__status');
                if (status && !status.textContent) status.textContent = 'Some interaction counts are temporarily unavailable.';
              }
            });
          })
          .catch(() => {
            viewCountElements.forEach((element) => { element.textContent = '—'; });
            reactionContainers.forEach(markReactionCountsUnavailable);
          });
      }, 800);
    }

    const authorNameElements = [...document.querySelectorAll('[data-author-verification-did]')];
    const authorDids = [...new Set(authorNameElements.map((element) => element.dataset.authorVerificationDid).filter(Boolean))];
    if (authorDids.length) {
        const query = new URLSearchParams();
        authorDids.forEach((did) => query.append('did', did));
        fetch('/api/verifications?' + query.toString(), { cache: 'force-cache' })
          .then((response) => response.ok ? response.json() : Promise.reject(new Error('Author verification request failed')))
          .then((result) => {
            const verifiedDids = new Set(result.verifiedDids || []);
            const badges = result.badges || {};
            const badgeStyles = {
              verified: { icon: 'fa-circle-check', label: 'Verified by Coffee & Code' },
              author: { icon: 'fa-feather', label: 'Coffee & Code author' },
              moderator: { icon: 'fa-shield-halved', label: 'Coffee & Code moderator' },
              developer: { icon: 'fa-code', label: 'Coffee & Code developer' },
            };
            // Story pages and the home feed only need the "real" badge —
            // verified. Author/moderator roles are already obvious from
            // context there, and the developer badge belongs only on a
            // user's profile page.
            const compactBadges = location.pathname === '/'
              || (location.pathname.startsWith('/author/') && location.pathname.split('/').filter(Boolean).length === 3);
            const userProfilePage = new RegExp('^/user/[^/]+/?$').test(location.pathname);
            authorNameElements.forEach((element) => {
              const did = element.dataset.authorVerificationDid;
              const listed = Array.isArray(badges[did]) ? badges[did] : badges[did] ? [badges[did]] : [];
              const types = [...new Set([...listed, ...(verifiedDids.has(did) ? ['verified'] : [])])]
                .filter((type) => type !== 'developer' || userProfilePage)
                .filter((type) => !compactBadges || type === 'verified');
              types.forEach((type) => {
                const style = badgeStyles[type];
                if (!style || element.querySelector('.author-verification-badge--' + type)) return;
                const badge = document.createElement('i');
                badge.className = 'fa-solid ' + style.icon + ' author-verification-badge author-verification-badge--' + type;
                badge.setAttribute('role', 'img');
                badge.setAttribute('aria-label', style.label);
                badge.title = style.label;
                element.append(badge);
              });
            });
          })
          .catch((error) => console.error('Could not load author verification badges:', error));
    }

    // Header back button: return to the previous page, falling back to home.
    const headerBack = document.querySelector('[data-header-back]');
    if (headerBack) {
      const cameFromSite = document.referrer && new URL(document.referrer, location.href).origin === location.origin;
      if (history.length > 1 || cameFromSite) {
        headerBack.addEventListener('click', () => { history.back(); });
      } else {
        headerBack.addEventListener('click', () => { location.assign('/'); });
      }
      // On the home page with nowhere to go back to, hide the button.
      if ((location.pathname === '/' || location.pathname === '') && !cameFromSite) {
        headerBack.style.display = 'none';
      }
    }

    // Remember scroll position per page so swiping back or pressing back
    // restores the reader's place even when the browser drops the history entry.
    try {
      if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
      const scrollMemoryKey = 'cc.scrollPositions';
      const readScrollMemory = () => {
        try { return JSON.parse(sessionStorage.getItem(scrollMemoryKey) || '{}') || {}; }
        catch (error) { return {}; }
      };
      const pageKey = location.pathname + location.search;
      const savedPositions = readScrollMemory();
      const savedY = savedPositions[pageKey];
      // Only restore on back/forward navigations. A fresh open of a post lands
      // at the top — the resume toast's button is the explicit way back down.
      const navType = (() => {
        try { return performance.getEntriesByType('navigation')[0]?.type; } catch (error) { return undefined; }
      })();
      if (typeof savedY === 'number' && savedY > 0 && navType === 'back_forward') {
        window.addEventListener('load', () => { window.scrollTo(0, savedY); }, { once: true });
      }
      let scrollSaveTimer;
      // Keep the most recently visited pages only; re-inserting the current
      // key moves it to the end so the oldest entries are dropped first.
      const scrollMemoryLimit = 50;
      const saveScrollPosition = () => {
        const positions = readScrollMemory();
        delete positions[pageKey];
        positions[pageKey] = Math.round(window.scrollY);
        const keys = Object.keys(positions);
        keys.slice(0, Math.max(0, keys.length - scrollMemoryLimit)).forEach((key) => { delete positions[key]; });
        try { sessionStorage.setItem(scrollMemoryKey, JSON.stringify(positions)); } catch (error) {}
      };
      window.addEventListener('scroll', () => {
        clearTimeout(scrollSaveTimer);
        scrollSaveTimer = setTimeout(saveScrollPosition, 120);
      }, { passive: true });
      window.addEventListener('pagehide', saveScrollPosition);
    } catch (error) {}

    // Back to top button + finger-following header hide/show (mobile, app-style)
    const siteHeader = document.querySelector('.site-header');
    const backToTopBtn = document.getElementById('backToTop');
    const mobileHeaderQuery = window.matchMedia('(max-width: 760px)');
    let lastScrollY = window.scrollY;
    let headerShift = 0;
    window.addEventListener('scroll', () => {
      const y = window.scrollY;
      siteHeader.classList.toggle('is-compact', y > 80);
      if (mobileHeaderQuery.matches) {
        const headerHeight = siteHeader.offsetHeight || 100;
        const delta = y - lastScrollY;
        if (y <= headerHeight) {
          headerShift = 0;
        } else {
          headerShift = Math.min(headerHeight, Math.max(0, headerShift + delta));
        }
        siteHeader.style.transform = headerShift > 0 ? 'translateY(' + (-headerShift) + 'px)' : '';
      } else if (headerShift !== 0) {
        headerShift = 0;
        siteHeader.style.transform = '';
      }
      lastScrollY = y;
      if (y > 300) {
        backToTopBtn.classList.add('show');
      } else {
        backToTopBtn.classList.remove('show');
      }
    }, { passive: true });
    backToTopBtn.addEventListener('click', () => {
      window.scrollTo({
        top: 0,
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
      });
    });

    // Hamburger menu
    const hamburgerBtn = document.getElementById('hamburgerBtn');
    const mobileNav = document.getElementById('mobileNav');
    const feedClientDialog = document.querySelector('[data-feed-client-dialog]');
    document.querySelectorAll('[data-feed-client-picker]').forEach((link) => {
      link.addEventListener('click', (event) => {
        if (!(feedClientDialog instanceof HTMLDialogElement) || typeof feedClientDialog.showModal !== 'function') return;
        event.preventDefault();
        feedClientDialog.showModal();
      });
    });
    feedClientDialog?.addEventListener('click', (event) => {
      if (event.target === feedClientDialog) feedClientDialog.close();
    });
    let searchModule;
    document.querySelectorAll('[data-open-search]').forEach((button) => {
      button.addEventListener('click', async (event) => {
        event.preventDefault();
        try {
          searchModule ||= loadModule('https://4f82ebeb-ab5a-498a-a186-aad0c0dd760a.search.ai.cloudflare.com/assets/v0.0.40/search-snippet.es.js')
            .catch((error) => {
              searchModule = undefined;
              throw error;
            });
          await searchModule;
          await customElements.whenDefined('search-modal-snippet');
          document.querySelector('search-modal-snippet')?.open();
        } catch (error) {
          console.error(error);
          window.location.assign('/search');
        }
      });
    });
    // "/" or Ctrl/⌘+K opens search from anywhere that isn't a text field. The
    // draft editor keeps its own shortcuts (⌘K inserts a link there).
    document.addEventListener('keydown', (event) => {
      if (event.defaultPrevented || event.isComposing || document.body.classList.contains('layout--editor')) return;
      const slash = event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey;
      const commandK = event.key.toLowerCase() === 'k' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
      if (!slash && !commandK) return;
      if (slash) {
        // Typing inside a web component (comment box, the search modal) is
        // retargeted to its host element, so look at the real origin and
        // treat any custom element as a place someone may be typing.
        const origin = event.composedPath ? event.composedPath()[0] : event.target;
        const host = event.target;
        const typing = (origin instanceof Element && (origin.closest('input, textarea, select') || origin.isContentEditable))
          || (host instanceof Element && host.tagName.includes('-'));
        if (typing) return;
      }
      const trigger = document.querySelector('[data-open-search]');
      if (!(trigger instanceof HTMLElement)) return;
      event.preventDefault();
      trigger.click();
    });
    const closeMobileNav = (restoreFocus = false) => {
      mobileNav.classList.remove('active');
      hamburgerBtn.setAttribute('aria-expanded', 'false');
      hamburgerBtn.setAttribute('aria-label', 'Open navigation');
      hamburgerBtn.textContent = '☰';
      if (restoreFocus) hamburgerBtn.focus();
    };
    hamburgerBtn.addEventListener('click', () => {
      const isActive = !mobileNav.classList.contains('active');
      mobileNav.classList.toggle('active', isActive);
      hamburgerBtn.setAttribute('aria-expanded', isActive);
      hamburgerBtn.setAttribute('aria-label', isActive ? 'Close navigation' : 'Open navigation');
      hamburgerBtn.textContent = isActive ? '×' : '☰';
    });
    mobileNav.addEventListener('click', (event) => {
      if (event.target instanceof Element && event.target.closest('a, [data-open-search]')) {
        closeMobileNav();
      }
    });
    document.addEventListener('click', (event) => {
      if (mobileNav.classList.contains('active')
        && event.target instanceof Node
        && !mobileNav.contains(event.target)
        && !hamburgerBtn.contains(event.target)) {
        closeMobileNav();
      }
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && mobileNav.classList.contains('active')) {
        closeMobileNav(true);
      }
    });
    window.addEventListener('resize', () => {
      if (window.innerWidth > 760 && mobileNav.classList.contains('active')) closeMobileNav();
    });

    // Mobile tab bar: highlight the tab matching the current section
    const tabBar = document.querySelector('.mobile-tab-bar');
    if (tabBar) {
      const currentPath = location.pathname.length > 1 && location.pathname.endsWith('/')
        ? location.pathname.slice(0, -1)
        : location.pathname;
      let bestLink = null;
      let bestLength = -1;
      tabBar.querySelectorAll('a[href]').forEach((link) => {
        const href = (link.getAttribute('href') || '').split('?')[0];
        if (!href) return;
        const isActive = href === '/'
          ? currentPath === '/'
          : currentPath === href || currentPath.startsWith(href + '/');
        if (isActive && href.length > bestLength) { bestLink = link; bestLength = href.length; }
      });
      if (bestLink) bestLink.setAttribute('aria-current', 'page');
    }

    const archive = document.querySelector('[data-archive-pagination]');
    const loadMoreButton = archive?.querySelector('[data-archive-load-more]');
    loadMoreButton?.addEventListener('click', async () => {
      const button = loadMoreButton;
      const status = archive.querySelector('[data-archive-load-status]');
      const cursor = archive.dataset.archiveCursor;
      if (!cursor || button.disabled) return;

      button.disabled = true;
      button.textContent = 'Loading stories…';
      if (status) status.textContent = '';
      try {
        const filters = archive.querySelector('form');
        const formData = filters ? new FormData(filters) : new FormData();
        const archiveFilters = {
          q: String(formData.get('q') || ''),
          author: String(formData.get('author') || ''),
          year: String(formData.get('year') || ''),
          sort: String(formData.get('sort') || 'newest'),
          image: formData.get('image') === '1'
        };
        const response = await fetch('/api/archive/more', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ state: JSON.parse(cursor), filters: archiveFilters })
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Could not load more stories.');

        const grid = archive.querySelector('[data-archive-grid]');
        const emptyState = archive.querySelector('[data-archive-empty]');
        const template = document.createElement('template');
        template.innerHTML = result.html || '';
        const existingUris = new Set(
          [...grid.querySelectorAll('[data-at-uri]')].map((element) => element.dataset.atUri)
        );
        let added = 0;
        [...template.content.children].forEach((story) => {
          const uri = story.querySelector('[data-at-uri]')?.dataset.atUri;
          if (uri && existingUris.has(uri)) return;
          if (uri) existingUris.add(uri);
          grid.append(story);
          added += 1;
        });
        if (added && emptyState) emptyState.hidden = true;

        const count = archive.querySelector('[data-archive-count]');
        if (count) {
          const total = Number(count.dataset.loadedCount || count.textContent.match(/^\d+/)?.[0] || 0) + added;
          count.dataset.loadedCount = String(total);
          count.textContent = total + ' ' + (total === 1 ? 'story' : 'stories') + ' loaded';
        }
        archive.dataset.archiveCursor = result.state ? JSON.stringify(result.state) : '';
        if (!result.hasMore || !result.state) {
          button.hidden = true;
          if (status) status.textContent = added ? 'You’ve reached the end of the archive.' : 'No more stories match these filters.';
        } else {
          button.textContent = 'Load 30 more stories';
          if (status && !added) status.textContent = 'No stories matched this page. Load more to continue searching.';
        }
      } catch (error) {
        if (status) status.textContent = error instanceof Error ? error.message : 'Could not load more stories.';
        button.textContent = 'Try again';
      } finally {
        button.disabled = false;
      }
    });
  

    // First-party Bluesky embeds, mirroring the official embed.bsky.app
    // embed.js behavior: resize iframes from their height postMessages, and
    // keep the embed color mode in step with the site theme (the server-rendered
    // src defaults to colorMode=system, which this refines to the actual theme).
    (function () {
      var colorModeOf = function () {
        return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
      };
      var tuneFrame = function (frame) {
        var src = frame.getAttribute('src') || '';
        if (src.indexOf('https://embed.bsky.app/embed/') !== 0) return;
        var mode = colorModeOf();
        if (src.indexOf('colorMode=' + mode) !== -1) return;
        var next = /colorMode=(light|dark|system)/.test(src)
          ? src.replace(/colorMode=(light|dark|system)/, 'colorMode=' + mode)
          : src + '&colorMode=' + mode;
        frame.setAttribute('src', next);
      };
      var tuneAll = function () {
        var frames = document.querySelectorAll('iframe[data-bluesky-id]');
        for (var i = 0; i < frames.length; i++) tuneFrame(frames[i]);
      };
      tuneAll();
      new MutationObserver(function (mutations) {
        mutations.forEach(function (mutation) {
          if (mutation.type === 'attributes') { tuneAll(); return; }
          mutation.addedNodes.forEach(function (node) {
            if (node.nodeType !== 1) return;
            if (node.matches && node.matches('iframe[data-bluesky-id]')) tuneFrame(node);
            var nested = node.querySelectorAll ? node.querySelectorAll('iframe[data-bluesky-id]') : [];
            for (var i = 0; i < nested.length; i++) tuneFrame(nested[i]);
          });
        });
      }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-theme'] });
      window.addEventListener('message', function (event) {
        if (event.origin !== 'https://embed.bsky.app') return;
        var data = event.data;
        if (!data || typeof data.id !== 'string' || !/^ccbsky[a-z0-9]+$/.test(data.id)) return;
        if (typeof data.height !== 'number' || data.height < 40 || data.height > 4000) return;
        var frame = document.querySelector('iframe[data-bluesky-id="' + data.id + '"]');
        if (frame) frame.style.height = Math.ceil(data.height) + 'px';
      });
    })();

    // Footer deploy freshness: the server stamps the running Worker version on
    // the footer; poll /api/version every 15 seconds and show a toast like the
    // reading-resume pill when a newer deployment is live.
    (function () {
      var marker = document.querySelector('[data-worker-version]');
      if (!marker) return;
      var renderedId = marker.getAttribute('data-worker-version');
      var versionToast;
      var showVersionToast = function () {
        if (versionToast || !document.body) return;
        versionToast = document.createElement('div');
        versionToast.className = 'reading-resume';
        versionToast.setAttribute('role', 'status');
        var text = document.createElement('span');
        text.textContent = 'A new version of Coffee & Code is available.';
        var actions = document.createElement('span');
        actions.className = 'reading-resume__actions';
        var reload = document.createElement('button');
        reload.type = 'button';
        reload.dataset.resumeGo = '';
        reload.textContent = 'Reload';
        reload.addEventListener('click', function () { window.location.reload(); });
        var dismiss = document.createElement('button');
        dismiss.type = 'button';
        dismiss.setAttribute('aria-label', 'Dismiss');
        dismiss.textContent = '×';
        dismiss.addEventListener('click', function () {
          if (versionToast) versionToast.remove();
          versionToast = undefined;
        });
        actions.append(reload, dismiss);
        versionToast.append(text, actions);
        document.body.append(versionToast);
      };
      // Only tabs someone is looking at poll: background and prerendered
      // tabs check once when they become visible, and polling stops for good
      // once a newer deployment has been found.
      var stale = false;
      var check = function () {
        if (stale || document.visibilityState !== 'visible' || document.prerendering) return;
        fetch('/api/version', { cache: 'no-store' })
          .then(function (res) { return res.ok ? res.json() : null; })
          .then(function (body) {
            if (!body || !body.id || body.id === renderedId) return;
            stale = true;
            window.clearInterval(poller);
            marker.classList.add('is-stale');
            showVersionToast();
          })
          .catch(function () { /* A failed check is not worth reporting. */ });
      };
      var poller = window.setInterval(check, 15 * 1000);
      document.addEventListener('visibilitychange', check);
    })();

    // Service worker: caches post pages (stale-while-revalidate) plus CDN
    // images and hashed assets (cache-first) so repeat visits render
    // instantly. Registration is best-effort — browsers without support just
    // keep the normal network path.
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', function () {
        navigator.serviceWorker.register('/sw.js').catch(function () { /* The site works fine without it. */ });
      });
    }

    // Use the browser's install prompt when it is available. Browsers without
    // this event keep their own native install affordance.
    let pendingInstallPrompt = null;
    const installButtons = [...document.querySelectorAll('[data-install-app]')];
    const installApiAvailable = typeof navigator.install === 'function';
    const isInstalledApp = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    if (installApiAvailable && !isInstalledApp) installButtons.forEach((button) => { button.hidden = false; });
    window.addEventListener('beforeinstallprompt', (event) => {
      if (installApiAvailable || isInstalledApp) return;
      event.preventDefault();
      pendingInstallPrompt = event;
      installButtons.forEach((button) => { button.hidden = false; });
    });
    window.addEventListener('appinstalled', () => {
      pendingInstallPrompt = null;
      installButtons.forEach((button) => { button.hidden = true; });
    });
    installButtons.forEach((installButton) => installButton.addEventListener('click', async () => {
      if (installApiAvailable) {
        try {
          await navigator.install();
          installButtons.forEach((button) => { button.hidden = true; });
        } catch (error) { /* The browser handles cancellation or install errors. */ }
        return;
      }
      if (!pendingInstallPrompt) return;
      pendingInstallPrompt.prompt();
      await pendingInstallPrompt.userChoice;
      pendingInstallPrompt = null;
      installButtons.forEach((button) => { button.hidden = true; });
    }));

    // "Clear stored data" on the account page empties the page/image/static
    // caches the service worker maintains. Auth lives in localStorage and is
    // deliberately untouched. The stats line reads each cache's size ledger —
    // the same ledger the worker writes to enforce its byte budgets.
    const storageStatsEl = document.querySelector('[data-storage-stats]');
    const renderStorageStats = async () => {
      if (!storageStatsEl || !('caches' in window)) return;
      const META_URL = location.origin + '/__cc-cache-meta';
      const LIMIT_LABELS = { 'cc-images': '100 MB', 'cc-pages': '10 MB', 'cc-static': '10 MB' };
      const NAME_LABELS = { 'cc-images': 'Images', 'cc-pages': 'Stories', 'cc-static': 'Assets' };
      const fmtBytes = (bytes) => bytes >= 1048576
        ? `${(bytes / 1048576).toFixed(1)} MB`
        : `${Math.max(1, Math.round(bytes / 1024))} KB`;
      try {
        const parts = [];
        for (const name of (await caches.keys()).sort()) {
          if (!name.startsWith('cc-')) continue;
          const cache = await caches.open(name);
          const keys = await cache.keys();
          const metaResponse = await cache.match(META_URL);
          const meta = metaResponse ? await metaResponse.json().catch(() => ({})) : undefined;
          let bytes = 0, entries = 0;
          for (const request of keys) {
            if (request.url === META_URL) continue;
            entries += 1;
            bytes += meta?.[request.url] || 0;
          }
          const label = Object.keys(NAME_LABELS).find((prefix) => name.startsWith(prefix));
          const nameLabel = label ? NAME_LABELS[label] : name;
          const cap = label ? ` of ${LIMIT_LABELS[label]} max` : '';
          parts.push(meta
            ? `${nameLabel}: ${fmtBytes(bytes)}${cap} (${entries} ${entries === 1 ? 'entry' : 'entries'})`
            : `${nameLabel}: ${entries} ${entries === 1 ? 'entry' : 'entries'}`);
        }
        storageStatsEl.textContent = parts.length ? parts.join(' · ') : 'Nothing cached yet.';
      } catch {
        storageStatsEl.textContent = '';
      }
    };
    void renderStorageStats();
    document.querySelectorAll('[data-clear-site-cache]').forEach(function (button) {
      button.addEventListener('click', async function () {
        const status = button.closest('section')?.querySelector('[data-clear-cache-status]');
        button.disabled = true;
        try {
          if (navigator.serviceWorker?.controller) {
            navigator.serviceWorker.controller.postMessage('CLEAR_CACHE');
          }
          if ('caches' in window) {
            const keys = await caches.keys();
            await Promise.all(keys.map((key) => caches.delete(key)));
          }
          if (status) status.textContent = 'Cached pages and images cleared. New visits will fetch fresh copies.';
          void renderStorageStats();
        } catch {
          if (status) status.textContent = 'Could not clear the cache. Try clearing site data in your browser settings.';
        } finally {
          button.disabled = false;
        }
      });
    });

    // Relative story dates ("3 hours ago") are rendered by the server, but a
    // page can be served from the service-worker cache long after that, so
    // re-derive them from the datetime attribute (same rules as
    // templates/home.ts relativeOrDate) and keep them current.
    (function () {
      var stamps = document.querySelectorAll('time[data-relative-time]');
      if (!stamps.length) return;
      var longDate = function (time) {
        return new Date(time).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
      };
      var label = function (time) {
        var ageMs = Date.now() - time;
        if (ageMs < 0) return longDate(time);
        var minutes = Math.floor(ageMs / 60000);
        if (minutes < 1) return 'Just now';
        if (minutes < 60) return minutes + ' min ago';
        var hours = Math.floor(minutes / 60);
        if (hours < 48) return hours + (hours === 1 ? ' hour' : ' hours') + ' ago';
        var days = Math.floor(hours / 24);
        if (days < 7) return days + (days === 1 ? ' day' : ' days') + ' ago';
        return longDate(time);
      };
      var refresh = function () {
        stamps.forEach(function (stamp) {
          var time = Date.parse(stamp.getAttribute('datetime') || '');
          if (Number.isFinite(time)) stamp.textContent = label(time);
        });
      };
      refresh();
      setInterval(refresh, 60000);
    })();

    // Front page: swap in newly published stories and reveal below-the-fold
    // sections as they scroll in.
    (function () {
      if (!document.querySelector('.front-page')) return;
      // The service worker answers with the cached front page instantly, then
      // posts HOME_NEW_POST when the network copy has a newer lead story. A
      // reader who hasn't started on the page yet gets the fresh copy swapped
      // in; one who is already scrolling or clicking is offered it instead of
      // having the page reload under them.
      var loadedAt = Date.now();
      var interacted = false;
      ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(function (type) {
        window.addEventListener(type, function () { interacted = true; }, { once: true, passive: true });
      });
      var newStoriesToast;
      var offerNewStories = function () {
        if (newStoriesToast || !document.body) return;
        newStoriesToast = document.createElement('div');
        newStoriesToast.className = 'reading-resume';
        newStoriesToast.setAttribute('role', 'status');
        var text = document.createElement('span');
        text.textContent = 'New stories have been published.';
        var actions = document.createElement('span');
        actions.className = 'reading-resume__actions';
        var show = document.createElement('button');
        show.type = 'button';
        show.dataset.resumeGo = '';
        show.textContent = 'Show';
        show.addEventListener('click', function () { window.location.reload(); });
        var dismiss = document.createElement('button');
        dismiss.type = 'button';
        dismiss.setAttribute('aria-label', 'Dismiss');
        dismiss.textContent = '×';
        dismiss.addEventListener('click', function () { newStoriesToast.remove(); });
        actions.append(show, dismiss);
        newStoriesToast.append(text, actions);
        document.body.append(newStoriesToast);
      };
      if (navigator.serviceWorker) {
        navigator.serviceWorker.addEventListener('message', function (event) {
          if (!event.data || event.data.type !== 'HOME_NEW_POST') return;
          var untouched = !interacted && window.scrollY < 40 && Date.now() - loadedAt < 8000;
          if (untouched && document.visibilityState === 'visible') window.location.reload();
          else offerNewStories();
        });
      }

      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      if (!('IntersectionObserver' in window)) return;
      var viewport = window.innerHeight;
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          entry.target.classList.add('home-reveal-in');
          io.unobserve(entry.target);
        });
      }, { rootMargin: '0px 0px -10% 0px', threshold: 0.01 });
      document.querySelectorAll('.archive-section, .most-read, .home-authors').forEach(function (el) {
        if (el.getBoundingClientRect().top < viewport * 0.9) return;
        el.classList.add('home-reveal');
        io.observe(el);
      });
      // Grid cards cascade column-by-column instead of popping as one block.
      document.querySelectorAll('.archive-story, .most-read__item, .author-card').forEach(function (el, index) {
        if (el.getBoundingClientRect().top < viewport * 0.9) return;
        el.classList.add('home-reveal');
        el.style.transitionDelay = ((index % 3) * 70) + 'ms';
        io.observe(el);
      });
    })();

    // Story outline: mark the section being read. The active section is the
    // last heading that has scrolled above roughly a third of the viewport.
    (function () {
      var outline = document.querySelector('[data-story-outline]');
      if (!outline) return;
      var entries = [];
      outline.querySelectorAll('a[href^="#"]').forEach(function (link) {
        var id;
        try { id = decodeURIComponent(link.getAttribute('href').slice(1)); } catch (error) { return; }
        var heading = document.getElementById(id);
        if (heading) entries.push({ heading: heading, link: link });
      });
      if (!entries.length) return;
      var current = null;
      var update = function () {
        var line = window.innerHeight * 0.35;
        var active = null;
        entries.forEach(function (entry) {
          if (entry.heading.getBoundingClientRect().top <= line) active = entry.link;
        });
        if (active === current) return;
        if (current) current.removeAttribute('aria-current');
        if (active) active.setAttribute('aria-current', 'location');
        current = active;
      };
      var ticking = false;
      window.addEventListener('scroll', function () {
        if (ticking) return;
        ticking = true;
        requestAnimationFrame(function () { ticking = false; update(); });
      }, { passive: true });
      update();
    })();
