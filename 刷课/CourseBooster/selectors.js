(() => {
  'use strict';

  const SITE_SELECTORS = {
    chaoxing: {
      name: '学习通',
      hostPattern: /chaoxing\.com$/i,
      videos: ['video', '#video_html5_api', 'video.vjs-tech'],
      quizContainers: [
        '#videoquiz',
        '.ans-videoquiz',
        '.tkTopic',
        '.x-videoquiz',
        '.videoquiz-wrap',
        '.pop-question',
        '[data-cb-quiz="chaoxing"]'
      ],
      quizTitles: [
        '.ans-videoquiz-title',
        '.tkTopic_title',
        '.Zy_TItle',
        '.topic-title',
        '.question-title',
        '.cb-quiz-title'
      ],
      quizOptions: [
        '.ans-videoquiz-opts li',
        '.ans-videoquiz-opts label',
        'ul.tkItem_ul li',
        'li.ans-videoquiz-opt',
        'label.cb-quiz-option',
        '.cb-quiz-option'
      ],
      quizSubmit: [
        '#videoquiz-submit',
        '.ans-videoquiz-submit',
        'a.ans-videoquiz-submit',
        '.tkSubmit',
        'button.submit',
        '.cb-quiz-submit'
      ],
      quizClose: [
        '#videoquiz-continue',
        '.ans-videoquiz-continue',
        '.tkContinue',
        '.continue-btn',
        '.ans-videoquiz-close',
        '.popClose',
        '.cb-quiz-close'
      ],
      nextButtons: [
        '.nextBtn',
        '.orientationright',
        '#prevNextFocusNext',
        '.jb_btn.next_btn',
        'a.next_chapter',
        '.prev_next .next',
        '.nextChapter',
        '.cb-next-btn'
      ],
      chapterTabContainers: [
        '#prev_tab .prev_ul',
        '.prev_ul',
        '.tabtags'
      ],
      chapterTabs: [
        '#prev_tab .prev_ul li',
        '.prev_ul li',
        '.tabtags span[id^="dct"]',
        '[id^="dct"]'
      ],
      activeChapterTab: [
        'li.active',
        'span.currents',
        '.currents',
        '.active'
      ],
      workQuestionBlocks: [
        '.TiMu',
        '.questionLi',
        '.singleQuesId',
        '.question-item',
        '.examPaper_subject'
      ],
      workQuestionTitles: [
        '.Zy_TItle',
        '.mark_name',
        '.qtTitle',
        '.stem_title',
        '.cb-work-title'
      ],
      workQuestionOptions: [
        '.stem_answer .answerBg',
        '.answerBg',
        '.Cy_ulTop li',
        'ul.Zy_ulTop li',
        '.mark_letter li',
        'label.el-radio',
        'label.el-checkbox',
        '.cb-work-option'
      ],
      unfinishedOrangeBadges: [
        '.orangeNew',
        '.jobUnfinishCount',
        '.roundpointStudent.orange01',
        '.catalog_points_yi'
      ],
      unfinishedOrangeClickables: [
        '.posCatalog_select:has(.orangeNew, .jobUnfinishCount, .roundpointStudent.orange01)',
        '.ncells:has(.orangeNew, .jobUnfinishCount, .roundpointStudent.orange01) a',
        '.cells:has(.orangeNew, .jobUnfinishCount, .roundpointStudent.orange01) a',
        'li:has(.orangeNew, .jobUnfinishCount, .roundpointStudent.orange01) a',
        '.catalog-item:has(.orangeNew, .jobUnfinishCount, .roundpointStudent.orange01)',
        '.orangeNew',
        '.jobUnfinishCount',
        '.roundpointStudent.orange01'
      ],
      activeChapterSelectors: [
        '.posCatalog_active',
        '.currents',
        '.catalog-item.active',
        '[data-active="true"]',
        '[aria-current="true"]'
      ],
      finishedChapterSelectors: [
        '.blue',
        '.icon_Completed',
        '[data-finished="true"]',
        '.finished'
      ]
    },
    zhihuishu: {
      name: '知到',
      hostPattern: /zhihuishu\.com$/i,
      videos: ['video', '#vjs_container_html5_api', 'video.vjs-tech'],
      quizContainers: [
        '.dialog-test',
        '.el-dialog__wrapper:has(.topic-item)',
        '.topic-item',
        '.question-wrapper',
        '.pop-up-box',
        '#playTopicBox',
        '.examPaper_subject',
        '[data-cb-quiz="zhihuishu"]'
      ],
      quizTitles: [
        '.topic-title',
        '.subject_describe',
        '.question-title',
        '.title-content',
        '.el-dialog__body .title',
        '.cb-quiz-title'
      ],
      quizOptions: [
        '.topic-option-item',
        '.nodeLab',
        '.el-radio',
        '.el-checkbox',
        'li.option-item',
        'label.option',
        '.cb-quiz-option'
      ],
      quizSubmit: [
        '.btn-submit',
        '.el-button--primary',
        'button.submit-btn',
        '.topic-submit',
        '.cb-quiz-submit'
      ],
      quizClose: [
        '.el-dialog__close',
        '.dialog-close',
        '.btn-close',
        '.close-btn',
        '.cb-quiz-close'
      ],
      nextButtons: [
        '.next_lesson_bg',
        '.next-lesson',
        '.nextLesson',
        'button.next-btn',
        '.cb-next-btn'
      ],
      unfinishedOrangeBadges: [],
      unfinishedOrangeClickables: [],
      activeChapterSelectors: [
        '.current_play',
        '.catalog-item.active',
        '[data-active="true"]'
      ],
      finishedChapterSelectors: [
        '.time_icofinish',
        '[data-finished="true"]',
        '.finished'
      ]
    }
  };

  function detectSiteKey(hostname = location.hostname) {
    if (SITE_SELECTORS.zhihuishu.hostPattern.test(hostname)) return 'zhihuishu';
    if (SITE_SELECTORS.chaoxing.hostPattern.test(hostname)) return 'chaoxing';
    return 'chaoxing';
  }

  function getOrderedSiteConfigs(hostname = location.hostname) {
    const primary = detectSiteKey(hostname);
    const secondary = primary === 'chaoxing' ? 'zhihuishu' : 'chaoxing';
    return [SITE_SELECTORS[primary], SITE_SELECTORS[secondary]];
  }

  window.COURSE_BOOSTER_SELECTORS = Object.freeze({
    sites: SITE_SELECTORS,
    detectSiteKey,
    getOrderedSiteConfigs
  });
})();
